// pakの位置の表が、全体を読んだときと同じ木になるかを確かめる
// 実行: npm run test:pak

import * as assert from 'assert';
import { memorySource, PakIndex } from '../../pak/pakIndex';
import { PakNode, parsePak } from '../../pak/parser';

interface TestNode { fourcc: string; body: number[]; children?: TestNode[] }

function encodeNode(n: TestNode): number[] {
	const children = n.children ?? [];
	const head = [...n.fourcc].map((c) => c.charCodeAt(0));
	head.push(children.length & 0xFF, children.length >> 8);
	if (n.body.length >= 0xFFFF) {
		const s = n.body.length;
		head.push(0xFF, 0xFF, s & 0xFF, (s >> 8) & 0xFF, (s >> 16) & 0xFF, s >>> 24);
	} else {
		head.push(n.body.length & 0xFF, n.body.length >> 8);
	}
	return [...head, ...n.body, ...children.flatMap(encodeNode)];
}

function encodePak(root: TestNode): Uint8Array {
	const header = [...'Simutrans object file\n'].map((c) => c.charCodeAt(0));
	return new Uint8Array([...header, 0x1A, 1, 0, 0, 0, ...encodeNode(root)]);
}

const text = (s: string): TestNode => ({ fourcc: 'TEXT', body: [...Buffer.from(s + '\0')] });

/** 通し番号の順に [種別, 子の数] を並べたもの */
function flatten(node: PakNode): [string, number][] {
	return [[node.type, node.children.length], ...node.children.flatMap(flatten)];
}

suite('PakIndex', () => {
	const data = encodePak({
		fourcc: 'ROOT', body: [], children: [
			{ fourcc: 'AAAA', body: [1, 2, 3], children: [text('Kohle'), text('(c) x')] },
			{ fourcc: 'ZZZZ', body: new Array(0x10000).fill(7), children: [{ fourcc: 'BBBB', body: [] }] },
			{ fourcc: 'CCCC', body: [], children: [] },
			{ fourcc: 'AAAA', body: [], children: [text('Holz')] },
		],
	});

	test('全体を読んだときと同じ木。名前と親も分かる', async () => {
		const index = await PakIndex.scan(memorySource(data));
		const pak = parsePak(data);
		assert.strictEqual(index.header, pak.header);
		assert.strictEqual(index.compilerVersion, 1);

		const expected = flatten(pak.root);
		assert.strictEqual(index.count, expected.length);
		const actual = expected.map((_, id) => [index.typeName(id), index.children(id).length]);
		assert.deepStrictEqual(actual, expected);

		assert.deepStrictEqual(index.children(0), [1, 4, 6, 7]);
		assert.strictEqual(index.parent(5), 4);
		assert.strictEqual(index.name(1), 'Kohle');
		assert.strictEqual(index.name(7), 'Holz');
		assert.strictEqual(index.name(4), undefined);
	});

	test('ボディは要求されたときに読む', async () => {
		const index = await PakIndex.scan(memorySource(data));
		const node = await index.node(1);
		assert.deepStrictEqual([node.type, node.version, node.size], ['AAAA', -1, 3]);
		assert.deepStrictEqual(node.children.map((c) => c.type), ['text', 'text']);
		assert.strictEqual((await index.node(4)).size, 0x10000);
	});

	test('途中で切れたファイル', async () => {
		await assert.rejects(PakIndex.scan(memorySource(data.subarray(0, data.length - 3))));
	});
});
