import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { decodeImage } from './image';
import { childLabels, xrefTarget } from './labels';
import { decodeString, FieldValue, PakNode } from './parser';
import { memorySource, PakIndex } from './pakIndex';
import { OBJ_TYPES, SCHEMAS } from './schema';
import { getWebviewContent } from './webview';
import { errorMessage } from '../shared/localize';

/** ツリーの1行分 */
interface ViewItem {
	/** 木を行きがけ順にたどった通し番号 */
	id: number;
	/** 種別のバッジに出す文字(FourCC) */
	badge: string;
	label: string;
	childCount: number;
}

/** 子の一覧の1行分 */
interface ViewChild extends ViewItem {
	/** 一覧の「値」欄: TEXT の文字列 / XREF の参照先名。無いものは空 */
	value: string;
	/** ピクセルを持つ画像なら大きさ */
	image?: { width: number; height: number };
}

/** 選んだノードの中身。画像のピクセルは大きいので含めず、画面から要求されたときに送る */
interface ViewDetail {
	id: number;
	/** [名前, 値, 型] */
	fields: [string, string, string][];
	/** ゲームが読めないなど、注意書きがあれば */
	note?: string;
	image?: { width: number; height: number };
	children: ViewChild[];
}

/** 画面から届くメッセージ */
type WebviewMessage =
	| { type: 'ready' }
	| { type: 'getNodes'; ids: number[] }
	| { type: 'getImages'; ids: number[] };

/** raw のフィールドをこのバイト数までは16進で出す。それより長いものはバイト数だけ */
const MAX_HEX_BYTES = 32;

/** 開いているpak。ボディは必要になったときにファイルから読む */
interface OpenPak {
	index: PakIndex;
	/** 変更されたら読み直すための、読んだときの更新日時と大きさ */
	stamp: string;
	close(): Promise<void>;
}

export class PakEditorProvider implements vscode.CustomReadonlyEditorProvider {
	static readonly viewType = 'simutrans-addon-tools.pakViewer';

	constructor(private readonly extensionUri: vscode.Uri) {}

	openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
		return { uri, dispose: () => {} };
	}

	async resolveCustomEditor(document: vscode.CustomDocument, webviewPanel: vscode.WebviewPanel): Promise<void> {
		const uri = document.uri;
		const webview = webviewPanel.webview;
		const mediaUri = vscode.Uri.joinPath(this.extensionUri, 'media', 'pak');
		const fileName = path.basename(uri.fsPath);

		webview.options = {
			enableScripts: true,
			localResourceRoots: [mediaUri],
		};
		webview.html = getWebviewContent(webview, mediaUri, fileName);

		let pak: OpenPak | undefined;
		webviewPanel.onDidDispose(() => { pak?.close(); });

		const load = async () => {
			try {
				// タブを切り替えて画面が作り直されたときは、ファイルが変わっていなければ表を使い回す
				const stat = await vscode.workspace.fs.stat(uri);
				const stamp = `${stat.mtime}/${stat.size}`;
				if (pak?.stamp !== stamp) {
					await pak?.close();
					pak = undefined;
					pak = await openPak(uri, stamp);
				}
				const index = pak.index;
				const root: ViewItem = { id: 0, badge: badge(index.typeName(0)), label: fileName, childCount: index.childCount(0) };
				await webview.postMessage({ type: 'load', root });
			} catch (err) {
				await webview.postMessage({ type: 'error', message: errorMessage(err) });
			}
		};

		// 画面のスクリプトの準備ができてから送る。画面が作り直されると ready が再度届くので、その都度読み込み直す
		webview.onDidReceiveMessage(async (msg: WebviewMessage) => {
			const index = pak?.index;
			switch (msg.type) {
				case 'ready':
					load();
					break;
				case 'getNodes': {
					if (!index) { break; }
					const nodes = await Promise.all(msg.ids.filter((id) => index.has(id)).map((id) => viewDetail(index, id)));
					const root = nodes.find((n) => n.id === 0);
					root?.fields.unshift(
						['file', fileName, ''],
						['size', `${index.size.toLocaleString()} bytes`, ''],
						['header', index.header.trimEnd(), 'string'],
						['compiler_version', String(index.compilerVersion), 'u32'],
					);
					webview.postMessage({ type: 'nodes', nodes });
					break;
				}
				case 'getImages': {
					if (!index) { break; }
					const images = await Promise.all(msg.ids.map(async (id) => {
						const img = index.has(id) ? decodeImage(await index.node(id).catch(() => undefined) ?? EMPTY_NODE) : undefined;
						return img
							? { id, width: img.width, height: img.height, rgba: new Uint8Array(img.rgba.buffer) }
							: { id };
					}));
					webview.postMessage({ type: 'images', images });
					break;
				}
			}
		});
	}
}

const EMPTY_NODE: PakNode = { type: '', version: 0, fields: {}, size: 0, unread: 0, children: [] };

/** ローカルのファイルは開いたままにして位置を指定して読む。それ以外(リモートなど)は全体を読む */
async function openPak(uri: vscode.Uri, stamp: string): Promise<OpenPak> {
	if (uri.scheme !== 'file') {
		const index = await PakIndex.scan(memorySource(await vscode.workspace.fs.readFile(uri)));
		return { index, stamp, close: async () => {} };
	}
	const file = await fs.promises.open(uri.fsPath, 'r');
	try {
		const size = (await file.stat()).size;
		const index = await PakIndex.scan({
			size,
			read: async (pos, len) => {
				const buf = Buffer.alloc(Math.max(0, Math.min(len, size - pos)));
				await file.read(buf, 0, buf.length, pos);
				return buf;
			},
		});
		return { index, stamp, close: () => file.close() };
	} catch (err) {
		await file.close();
		throw err;
	}
}

async function viewDetail(index: PakIndex, id: number): Promise<ViewDetail> {
	let node: PakNode;
	try {
		node = await index.node(id);
	} catch (err) {
		// ボディが壊れていても木はたどれるので、そのノードだけ注意書きにする
		node = { ...EMPTY_NODE, type: index.typeName(id), children: index.children(id).map((c) => ({ ...EMPTY_NODE, type: index.typeName(c) })) };
		return { id, fields: [], note: errorMessage(err), children: await viewChildren(index, id, node) };
	}
	return { id, fields: viewFields(node), note: note(node), image: imageSize(node), children: await viewChildren(index, id, node) };
}

/** 名前を持つノード(車両や建物など)は名前で、それ以外は親から見た役割で表す */
async function viewChildren(index: PakIndex, id: number, node: PakNode): Promise<ViewChild[]> {
	const labels = childLabels(node);
	return Promise.all(index.children(id).map(async (c, i) => {
		const type = index.typeName(c);
		const child: ViewChild = { id: c, badge: badge(type), label: index.name(c) || labels[i], childCount: index.childCount(c), value: '' };
		// 値や画像の大きさが要る種別だけボディを読む
		if (type === 'text' || type === 'xref' || type === 'image') {
			const n = await index.node(c).catch(() => undefined);
			if (n) {
				child.value = summary(n);
				child.image = imageSize(n);
			}
		}
		return child;
	}));
}

function imageSize(node: PakNode): { width: number; height: number } | undefined {
	const { w, h } = node.fields;
	return node.type === 'image' && typeof w === 'number' && typeof h === 'number' && w > 0 && h > 0 ? { width: w, height: h } : undefined;
}

/** 子の一覧の「値」欄 */
function summary(node: PakNode): string {
	if (node.type === 'xref') {
		return xrefTarget(node)?.name ?? '';
	}
	const raw = node.fields.text;
	return node.type === 'text' && raw instanceof Uint8Array ? decodeString(raw) : '';
}

/** 種別のバッジ: FourCC の末尾の \0 を除いたもの。表示できない文字を含む未知の種別は16進 */
function badge(type: string): string {
	const fourcc = OBJ_TYPES[type] ?? type;
	if (/^[\x20-\x7E]+\0*$/.test(fourcc)) {
		return fourcc.replace(/\0+$/, '');
	}
	return [...fourcc].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('').toUpperCase();
}

function note(node: PakNode): string | undefined {
	if (node.version < 0) {
		return vscode.l10n.t('Unknown node type. The game skips this node and its children.');
	}
	if (!SCHEMAS[node.type]?.[node.version]) {
		return vscode.l10n.t('Unknown version {0}. The fields cannot be read.', node.version);
	}
	if (node.unread > 0) {
		return vscode.l10n.t('{0} bytes at the end of the body were not read.', node.unread);
	}
	return undefined;
}

function viewFields(node: PakNode): [string, string, string][] {
	const schema = SCHEMAS[node.type];
	const out: [string, string, string][] = [];
	// バージョンのある種別だけバージョンを出す
	if (schema && (Object.keys(schema).length > 1 || node.version > 0)) {
		out.push(['version', String(node.version), '']);
	}
	const types = new Map(schema?.[node.version] ?? []);
	for (const [name, value] of Object.entries(node.fields)) {
		const type = types.get(name) ?? '';
		if (node.type === 'xref' && name === 'type') {
			out.push([name, xrefTarget(node)!.type, 'fourcc']);
		} else if (value instanceof Uint8Array && isString(node, name)) {
			out.push([name, decodeString(value), 'string']);
		} else {
			out.push([name, formatValue(value), type]);
		}
	}
	return out;
}

/** 文字列として読むフィールドか */
function isString(node: PakNode, name: string): boolean {
	return (node.type === 'text' && name === 'text') || (node.type === 'xref' && name === 'name') || name === 'sound_name';
}

function formatValue(value: FieldValue): string {
	if (!(value instanceof Uint8Array)) {
		return String(value);
	}
	if (value.length > MAX_HEX_BYTES) {
		return `(${value.length.toLocaleString()} bytes)`;
	}
	return [...value].map((b) => b.toString(16).padStart(2, '0')).join(' ').toUpperCase();
}
