// pakファイルのノードの位置の表
// 大きいpak(数GB・100万ノード)でも開けるよう、最初はヘッダだけをたどって位置を覚え、
// ボディは必要になったときにファイルのその位置から読む

import { decodeNode, decodeString, PakNode, PakParseError, typeNameOf } from './parser';

/** pakファイルの中身を位置を指定して読むもの。ファイルの終わりを越える分は短く返す */
export interface PakSource {
	size: number;
	read(pos: number, len: number): Promise<Uint8Array>;
}

/** メモリ上のバイト列を PakSource にする */
export function memorySource(data: Uint8Array): PakSource {
	return { size: data.length, read: async (pos, len) => data.subarray(pos, pos + len) };
}

/** 走査のときに一度に読む量 */
const CHUNK_SIZE = 4 * 1024 * 1024;

/**
 * ノードは木を行きがけ順にたどった通し番号で表す(ルートが0)。
 * 子は「自分 + 1」から始まり、次の兄弟は「子孫の最後 + 1」(end)にある
 */
export class PakIndex {
	/** 0x1A より前のヘッダ文字列 */
	header = '';
	/** makeobj のバージョン(ヘッダ直後のu32) */
	compilerVersion = 0;
	/** ノードの数 */
	count = 0;

	private fourccs: string[] = [];
	private fourccIds = new Map<string, number>();
	private type = new Uint16Array(0);
	private bodyPos = new Float64Array(0);
	private bodySize = new Uint32Array(0);
	private nchildren = new Uint16Array(0);
	/** 子孫の最後の次の通し番号 */
	private end = new Uint32Array(0);
	private parentOf = new Int32Array(0);
	/** 名前を持つノード(子の先頭が text)の名前 */
	private names = new Map<number, string>();

	private constructor(private readonly source: PakSource) {}

	/** ヘッダだけをたどって表を作る。ボディは名前の text だけ読む */
	static async scan(source: PakSource): Promise<PakIndex> {
		const index = new PakIndex(source);
		const reader = new ChunkReader(source);

		const head = await reader.bytes(0, Math.min(source.size, 4096));
		const end = head.indexOf(0x1A);
		if (end < 0 || end + 5 > source.size) {
			throw new PakParseError('Not a pak file (header not found).');
		}
		index.header = new TextDecoder('latin1').decode(head.subarray(0, end));
		index.compilerVersion = new DataView(head.buffer, head.byteOffset, head.byteLength).getUint32(end + 1, true);

		let pos = end + 5;
		/** 子を読んでいる途中のノードと、残りの子の数 */
		const stack: { id: number; remaining: number }[] = [];
		do {
			if (pos + 8 > source.size) {
				throw new PakParseError('Unexpected end of file at offset {0}.', pos);
			}
			const h = await reader.bytes(pos, 12);
			const fourcc = String.fromCharCode(h[0], h[1], h[2], h[3]);
			const nchildren = h[4] | (h[5] << 8);
			let size = h[6] | (h[7] << 8);
			pos += 8;
			if (size === 0xFFFF) {
				if (pos + 4 > source.size) {
					throw new PakParseError('Unexpected end of file at offset {0}.', pos);
				}
				size = (h[8] | (h[9] << 8) | (h[10] << 16) | (h[11] << 24)) >>> 0;
				pos += 4;
			}
			if (pos + size > source.size) {
				throw new PakParseError('Node body exceeds the end of file at offset {0}.', pos);
			}

			const parent = stack.length ? stack[stack.length - 1].id : -1;
			const id = index.add(fourcc, pos, size, nchildren, parent);
			if (fourcc === 'TEXT' && parent >= 0 && id === parent + 1) {
				index.names.set(parent, decodeString(await reader.bytes(pos, size)));
			}
			pos += size;

			if (nchildren > 0) {
				stack.push({ id, remaining: nchildren });
				continue;
			}
			// 子の無いノードで終わった。読み終えた親を閉じていく
			index.end[id] = index.count;
			while (stack.length) {
				const top = stack[stack.length - 1];
				if (--top.remaining > 0) {
					break;
				}
				stack.pop();
				index.end[top.id] = index.count;
			}
		} while (stack.length);
		return index;
	}

	private add(fourcc: string, bodyPos: number, size: number, nchildren: number, parent: number): number {
		const id = this.count++;
		if (id >= this.type.length) {
			this.grow(Math.max(1024, this.type.length * 2));
		}
		let t = this.fourccIds.get(fourcc);
		if (t === undefined) {
			t = this.fourccs.push(fourcc) - 1;
			this.fourccIds.set(fourcc, t);
		}
		this.type[id] = t;
		this.bodyPos[id] = bodyPos;
		this.bodySize[id] = size;
		this.nchildren[id] = nchildren;
		this.parentOf[id] = parent;
		return id;
	}

	private grow(capacity: number): void {
		const grown = <T extends Uint16Array | Uint32Array | Int32Array | Float64Array>(a: T, make: (n: number) => T): T => {
			const b = make(capacity);
			b.set(a);
			return b;
		};
		this.type = grown(this.type, (n) => new Uint16Array(n));
		this.bodyPos = grown(this.bodyPos, (n) => new Float64Array(n));
		this.bodySize = grown(this.bodySize, (n) => new Uint32Array(n));
		this.nchildren = grown(this.nchildren, (n) => new Uint16Array(n));
		this.end = grown(this.end, (n) => new Uint32Array(n));
		this.parentOf = grown(this.parentOf, (n) => new Int32Array(n));
	}

	/** ファイルのバイト数 */
	get size(): number {
		return this.source.size;
	}

	has(id: number): boolean {
		return Number.isInteger(id) && id >= 0 && id < this.count;
	}

	/** obj_type名。未知の種別は FourCC そのもの */
	typeName(id: number): string {
		return typeNameOf(this.fourccs[this.type[id]]);
	}

	parent(id: number): number {
		return this.parentOf[id];
	}

	childCount(id: number): number {
		return this.nchildren[id];
	}

	children(id: number): number[] {
		const out: number[] = [];
		for (let c = id + 1, i = 0; i < this.nchildren[id]; i++, c = this.end[c]) {
			out.push(c);
		}
		return out;
	}

	/** 名前を持つノードの名前 */
	name(id: number): string | undefined {
		return this.names.get(id);
	}

	/** ボディを読んだノード。children には子の種別だけを入れる(フィールドは空) */
	async node(id: number): Promise<PakNode> {
		const pos = this.bodyPos[id];
		const node = decodeNode(this.fourccs[this.type[id]], await this.source.read(pos, this.bodySize[id]), pos);
		node.children = this.children(id).map((c) => ({ type: this.typeName(c), version: 0, fields: {}, size: this.bodySize[c], unread: 0, children: [] }));
		return node;
	}
}

/** 先の分もまとめて読んでおき、小さな読み取りを減らす */
class ChunkReader {
	private buf: Uint8Array = new Uint8Array(0);
	private start = 0;

	constructor(private readonly source: PakSource) {}

	/** pos から len バイト(ファイルの終わりを越える分は短くなる) */
	async bytes(pos: number, len: number): Promise<Uint8Array> {
		if (pos < this.start || pos + len > this.start + this.buf.length) {
			this.buf = await this.source.read(pos, Math.max(len, CHUNK_SIZE));
			this.start = pos;
		}
		return this.buf.subarray(pos - this.start, pos - this.start + len);
	}
}
