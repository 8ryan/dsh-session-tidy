// 离线自测：不依赖 DSH 运行时，用假的 ctx + 临时工作区验证整理逻辑。
// 运行：node scripts/self-test.mjs
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { scanFrames, readHeader, rewriteHeaderCwd, compatRegistryForTest } from '../vendor/mover/index.js';

const ROOT = path.resolve(import.meta.dirname, '..');
// 临时工作区必须放在插件包外：插件自身目录永不参与整理（SELF_ROOT）
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tidy-test-'));
process.env.DSH_HOME = path.join(TMP, 'home');
const { _internals, shortId, sanitizeName, folderNameFor, apply: pluginApply, CHANNEL: PLUGIN_CHANNEL } = await import('../lib/index.js');

let failures = 0;
function check(label, condition, extra) {
	if (condition) {
		console.log(`  ✓ ${label}`);
		return;
	}
	failures += 1;
	console.log(`  ✗ ${label}${extra === undefined ? '' : ` → ${JSON.stringify(extra)}`}`);
}

async function write(file, text) {
	await fsp.mkdir(path.dirname(file), { recursive: true });
	await fsp.writeFile(file, text, 'utf8');
}

function toolCall(seq, name, args, time = Date.now()) {
	// 带 time：真实日志事件都有时间戳，补收逻辑要靠它算会话时间窗。
	return { type: 'tool/call', seq, time, data: { turn: 1, step: seq, callId: `call_${seq}`, name, arguments: JSON.stringify(args) } };
}

// 造一份「一帧一条事件」的多帧 zstd 会话日志（和 DSH 真实日志同构）
async function writeSessionLog(sessionId, events) {
	const dir = path.join(process.env.DSH_HOME, 'sessions', '--proj-test--', sessionId);
	await fsp.mkdir(dir, { recursive: true });
	const frames = events.map((event) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`, 'utf8')));
	await fsp.writeFile(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.concat(frames));
}

function zstdFrame(text, checksum = true) {
	return zlib.zstdCompressSync(Buffer.from(text, 'utf8'), checksum ? { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } } : undefined);
}

function sessionLogFile(sessionId) {
	const dir = path.join(process.env.DSH_HOME, 'sessions');
	if (!fs.existsSync(dir)) return undefined;
	for (const project of fs.readdirSync(dir)) {
		const file = path.join(dir, project, sessionId, 'session.v4.jsonl.zstd');
		if (fs.existsSync(file)) return file;
	}
	return undefined;
}

// 写一份真实 DSH 形状的日志：首帧恰好一行 session header，后续每个事件独立成帧。
async function writeCanonicalSessionLog(sessionId, header, events) {
	const file = path.join(process.env.DSH_HOME, 'sessions', '--proj-test--', sessionId, 'session.v4.jsonl.zstd');
	await fsp.mkdir(path.dirname(file), { recursive: true });
	const frames = [zstdFrame(`${JSON.stringify(header)}\n`), ...events.map((event) => zstdFrame(`${JSON.stringify(event)}\n`))];
	await fsp.writeFile(file, Buffer.concat(frames));
}

async function writeRawSessionLog(sessionId, frameTexts) {
	const file = path.join(process.env.DSH_HOME, 'sessions', '--proj-test--', sessionId, 'session.v4.jsonl.zstd');
	await fsp.mkdir(path.dirname(file), { recursive: true });
	await fsp.writeFile(file, Buffer.concat(frameTexts.map((text) => zstdFrame(text))));
}

function readZstdFrameDetails(sessionId) {
	const file = sessionLogFile(sessionId);
	const buffer = fs.readFileSync(file);
	return scanFrames(buffer).map(([start, end]) => ({
		start,
		end,
		text: zlib.zstdDecompressSync(buffer.subarray(start, end)).toString('utf8'),
		checksum: (buffer[start + 4] & 0x04) !== 0,
		bytes: buffer.subarray(start, end)
	}));
}

function sessionLogText(sessionId) {
	const file = sessionLogFile(sessionId);
	if (!file) return '';
	const buffer = fs.readFileSync(file);
	return scanFrames(buffer).map(([start, end]) => zlib.zstdDecompressSync(buffer.subarray(start, end)).toString('utf8')).join('');
}

function countSymlinks(dir, found = []) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const abs = path.join(dir, entry.name);
		if (entry.isSymbolicLink()) { found.push(abs); continue; }
		if (entry.isDirectory()) countSymlinks(abs, found);
	}
	return found;
}

function makeCtx(workspaceOrList, sessions, openSessions = new Set()) {
	const workspaces = Array.isArray(workspaceOrList) ? workspaceOrList : [workspaceOrList];
	const primary = workspaces[0];
	const events = new Map();
	const readCounts = new Map();
	for (const [id, def] of Object.entries(sessions)) events.set(id, def.events);
	const sessionWorkspace = (id) => workspaces.find((w) => w.id === (sessions[id].workspaceId ?? primary.id)) ?? primary;
	const snapshots = Object.entries(sessions).map(([id, def], index) => ({
		header: {
			id,
			cwd: def.cwd ?? sessionWorkspace(id).path,
			createdAt: def.createdAt ?? (1000 + index),
			parentSession: def.parentSession,
			origin: def.origin,
			delegationDepth: def.delegationDepth
		},
		revision: def.revision ?? 1,
		sizeBytes: 1
	}));
	return {
		_fake: true,
		_readCounts: readCounts,
		get(key) {
			if (key === 'workspaceRegistry') {
				return {
					list: () => workspaces.map((workspace) => ({
						id: workspace.id,
						path: workspace.path,
						title: workspace.title,
						sessionIds: workspace.sessionIds ?? Object.keys(sessions).filter((id) => !sessions[id].parentSession && sessionWorkspace(id).id === workspace.id)
					}))
				};
			}
			if (key === 'sessionPersistence') {
				return {
					list: async () => snapshots,
					open: async (id) => ({
						header: {
							id,
							cwd: sessions[id]?.cwd ?? sessionWorkspace(id).path,
							parentSession: sessions[id]?.parentSession,
							origin: sessions[id]?.origin
						},
						read: async () => {
							readCounts.set(id, (readCounts.get(id) ?? 0) + 1);
							return { eventState: {}, events: events.get(id) ?? [] };
						},
						close: async () => {}
					})
				};
			}
			if (key === 'agents') {
				return { get: (id) => ({ status: sessions[id]?.running ? 'running' : 'idle' }) };
			}
			if (key === 'sessions') {
				return { get: (id) => openSessions.has(id) ? { header: { id } } : undefined };
			}
			return undefined;
		},
		on() { return () => {}; },
		effect(fn) { fn(); },
		inject(deps, cb) { cb(this); },
		logger: { info() {}, warn() {} }
	};
}

async function main() {
	await fsp.rm(TMP, { recursive: true, force: true });
	const workspace = { id: 'ws-1', path: path.join(TMP, 'workspace'), title: '演示工作区' };
	await fsp.mkdir(workspace.path, { recursive: true });

	console.log('命名');
	check('8 位短 ID', shortId('session-abcd1234-ffff') === 'abcd1234', shortId('session-abcd1234-ffff'));
	check('非法字符被替换', sanitizeName('a/b:c*d') === 'a_b_c_d', sanitizeName('a/b:c*d'));
	check('文件夹名', folderNameFor('报告 整理', 'session-1234abcd-x') === '报告 整理-1234abcd');

	console.log('准备场景');
	const outA = path.join(workspace.path, 'docs', 'report.md');
	const outB = path.join(workspace.path, 'data.csv');
	const outside = path.join(TMP, '外部', 'other.txt');
	const untouched = path.join(workspace.path, 'notes-unrelated.txt');
	await write(outA, 'A');
	await write(outB, 'B');
	await write(outside, 'X');
	await write(untouched, 'N');
	await write(path.join(workspace.path, 'node_modules', 'pkg.js'), 'nm');

	const sessions = {
		'session-aaaa1111-0000-0000-0000-000000000001': {
			title: '生成报告',
			events: [
				{ type: 'session/title', seq: 1, data: { title: '生成报告' } },
				toolCall(2, 'write', { file_path: 'docs/report.md' }),
				toolCall(3, 'write', { file_path: 'data.csv' }),
				toolCall(4, 'write', { file_path: outside }),
				toolCall(5, 'write', { file_path: 'node_modules/pkg.js' }),
				toolCall(6, 'read', { file_path: 'notes-unrelated.txt' })
			]
		},
		'session-bbbb2222-0000-0000-0000-000000000002': {
			title: '仍在运行',
			running: true,
			events: [toolCall(1, 'write', { file_path: 'busy.txt' })]
		}
	};
	await write(path.join(workspace.path, 'busy.txt'), 'busy');
	await writeSessionLog('session-aaaa1111-0000-0000-0000-000000000001', [
		{ type: 'session/title', seq: 1, data: { title: '生成报告' } },
		toolCall(2, 'write', { file_path: outA }),
		toolCall(3, 'write', { file_path: outB })
	]);
	const ctx = makeCtx(workspace, sessions);

	console.log('预览');
	const preview = await _internals.runTidy(ctx, { preview: true });
	const previewRows = preview.value.workspaces[0].rows;
	const a = previewRows.find((row) => row.sessionId.includes('aaaa1111'));
	const b = previewRows.find((row) => row.sessionId.includes('bbbb2222'));
	check('会话全部枚举', previewRows.length === 2, previewRows.length);
	check('只归属本会话写出的工作区文件', a.files.length === 2 && a.files.includes('docs/report.md') && a.files.includes('data.csv'), a.files);
	check('工作区外文件被排除', !a.files.some((f) => f.includes('other.txt')), a.files);
	check('node_modules 被排除', !a.files.some((f) => f.includes('node_modules')), a.files);
	check('无关文件不动', !a.files.includes('notes-unrelated.txt'), a.files);
	check('进行中会话被跳过', b.running === true && b.status === 'skipped', b);
	const folderA = '生成报告-aaaa1111';
	check('预览使用会话名+8位ID', a.folder === folderA, a.folder);
	check('预览不落盘', !fs.existsSync(path.join(workspace.path, folderA)) && fs.existsSync(outA));

	console.log('执行整理');
	const applied = await _internals.runTidy(ctx, { preview: false });
	const rowA = applied.value.workspaces[0].rows.find((row) => row.sessionId.includes('aaaa1111'));
	check('移动 2 个文件', rowA.moved === 2, rowA.moved);
	check('归档夹已建', fs.existsSync(path.join(workspace.path, folderA, 'docs', 'report.md')), rowA.folder);
	check('归档文件内容正确', fs.readFileSync(path.join(workspace.path, folderA, 'docs', 'report.md'), 'utf8') === 'A');
	check('原路径不再有文件（真实移动，不留链接）', !fs.existsSync(outA) && !fs.existsSync(outB));
	check('工作区里没有任何符号链接', countSymlinks(workspace.path).length === 0, countSymlinks(workspace.path));
	check('归档文件可读', fs.readFileSync(path.join(workspace.path, folderA, 'docs', 'report.md'), 'utf8') === 'A');
	const archivedA = path.join(workspace.path, folderA, 'docs', 'report.md');
	const logAfter = sessionLogText('session-aaaa1111-0000-0000-0000-000000000001');
	check('会话日志里的旧路径被改写到归档位置', logAfter.includes(archivedA) && !logAfter.includes(outA), logAfter.slice(0, 200));
	const backups = fs.existsSync(path.join(process.env.DSH_HOME, '.tidy-backup')) ? fs.readdirSync(path.join(process.env.DSH_HOME, '.tidy-backup')) : [];
	check('改写前备份了会话日志', backups.length > 0, backups);
	check('报告路径更新数量', (applied.value.totals.rewritten || 0) >= 1, applied.value.totals);
	check('工作区外文件没动', fs.readFileSync(outside, 'utf8') === 'X');
	check('无关文件没动', fs.readFileSync(untouched, 'utf8') === 'N');
	check('进行中会话文件没动', fs.readFileSync(path.join(workspace.path, 'busy.txt'), 'utf8') === 'busy');

	console.log('进行中的会话不改名、不动文件');
	const cacheDirB = path.join(process.env.DSH_HOME, 'storages', 'session_projcache', 'sessions');
	await fsp.mkdir(cacheDirB, { recursive: true });
	await write(path.join(cacheDirB, 'session-bbbb2222-0000-0000-0000-000000000002.json'), JSON.stringify({
		version: 7, record: { rows: { title: { ver: 1, seq: 9, val: '改过名的运行中会话' } } }
	}));
	await write(path.join(workspace.path, '仍在运行-bbbb2222', 'busy.txt'), 'busy');
	const runNamedCtx = await _internals.runTidy(ctx, { preview: false });
	const rowB2 = runNamedCtx.value.workspaces[0].rows.find((row) => row.sessionId.includes('bbbb2222'));
	check('运行中会话的归档夹不改名', fs.existsSync(path.join(workspace.path, '仍在运行-bbbb2222', 'busy.txt')) && !fs.existsSync(path.join(workspace.path, '改过名的运行中会话-bbbb2222')), fs.readdirSync(workspace.path));
	check('运行中会话状态仍是跳过', rowB2.status === 'skipped' && rowB2.running === true, rowB2);
	check('运行中会话的文件没被移动', fs.readFileSync(path.join(workspace.path, 'busy.txt'), 'utf8') === 'busy');

	console.log('重复执行幂等');
	const again = await _internals.runTidy(ctx, { preview: false });
	const rowAgain = again.value.workspaces[0].rows.find((row) => row.sessionId.includes('aaaa1111'));
	check('第二次不再移动', rowAgain.moved === 0, rowAgain.moved);
	check('第二次不再产生文件或链接', !fs.existsSync(outA) && countSymlinks(workspace.path).length === 0);

	console.log('归档后原位置又出现真实文件，会再归档一次');
	await write(outA, 'A2');
	const reArchive = await _internals.runTidy(ctx, { preview: false });
	const rowRe = reArchive.value.workspaces[0].rows.find((row) => row.sessionId.includes('aaaa1111'));
	check('重建的文件被再次归档', !fs.existsSync(outA), fs.existsSync(outA));
	check('归档夹里多了一份', fs.readdirSync(path.join(workspace.path, folderA, 'docs')).some((n) => n.startsWith('report')), fs.readdirSync(path.join(workspace.path, folderA, 'docs')));
	check('二次归档记了移动数', rowRe.moved >= 1, rowRe.moved);
	check('变空的目录被收掉', !fs.existsSync(path.join(workspace.path, 'docs')), fs.readdirSync(workspace.path));

	console.log('扫描后文件被外部脚本放回原位置，仍会再次归档');
	const restoredWs = path.join(TMP, 'restored-ws');
	const restoredSid = 'session-rest1234-ffff';
	const restoredRel = path.join('proj', 'a.txt');
	const restoredAbs = path.join(restoredWs, restoredRel);
	await write(restoredAbs, 'v1');
	const restoredEvents = [
		{ type: 'session/title', seq: 0, data: { title: '复原工区' } },
		toolCall(1, 'write', { file_path: restoredAbs, content: 'v1' })
	];
	await writeSessionLog(restoredSid, restoredEvents);
	const restoredCtx = makeCtx({ id: 'ws-restored', title: '复原工区', path: restoredWs }, {
		[restoredSid]: { events: restoredEvents, cwd: restoredWs, revision: 'r1', createdAt: Date.now() - 60000 }
	});
	await _internals.runTidy(restoredCtx, { preview: false });
	// 再造一次扫描（日志有新事件 → revision 变化），此时原位置没有文件，files 会被清空
	restoredEvents.push(toolCall(2, 'read', { file_path: path.join(restoredWs, 'proj') }));
	await writeSessionLog(restoredSid, restoredEvents);
	restoredCtx._fake && (restoredCtx._fake = true);
	await _internals.runTidy(restoredCtx, { preview: false });
	await write(restoredAbs, 'v2');
	const restoredAgain = await _internals.runTidy(restoredCtx, { preview: false });
	const restoredRow = restoredAgain.value.workspaces[0].rows.find((row) => row.sessionId === restoredSid);
	check('放回的文件被再次归档', !fs.existsSync(restoredAbs));
	check('登记了复原数量', restoredRow.moved >= 1 || restoredRow.restored >= 1, restoredRow);

	console.log('重复归档夹（分隔符不同）会被合并成一个');
	const dupWs = path.join(TMP, 'dup-ws');
	const dupSid = 'session-dup00001-0000';
	const dupOldRel = path.join('重复__dup00001', 'old.txt');
	await write(path.join(dupWs, dupOldRel), 'old');
	const dupEvents = [
		{ type: 'session/title', seq: 0, data: { title: '重复' } },
		toolCall(1, 'read', { file_path: path.join(dupWs, '重复') })
	];
	await writeSessionLog(dupSid, dupEvents);
	const dupCtx = makeCtx({ id: 'ws-dup', title: '重复工作区', path: dupWs }, {
		[dupSid]: { events: dupEvents, cwd: dupWs, revision: 'r1', createdAt: Date.now() - 60000 }
	});
	const dupRun = await _internals.runTidy(dupCtx, { preview: false });
	const dupRow = dupRun.value.workspaces[0].rows.find((row) => row.sessionId === dupSid);
	check('旧分隔符的归档夹被认出来并改名', fs.existsSync(path.join(dupWs, '重复-dup00001')) && !fs.existsSync(path.join(dupWs, '重复__dup00001')), fs.readdirSync(dupWs));
	check('里面的文件跟着走', fs.existsSync(path.join(dupWs, '重复-dup00001', 'old.txt')));
	check('记了改名', dupRow.renamed === true, dupRow);

	const dup2Sid = 'session-dup00002-0000';
	await write(path.join(dupWs, '重复2-dup00002', 'b.txt'), 'b');
	await write(path.join(dupWs, '重复2__dup00002', 'c.txt'), 'c');
	const dup2Events = [
		{ type: 'session/title', seq: 0, data: { title: '重复2' } },
		toolCall(1, 'read', { file_path: path.join(dupWs, '重复2') })
	];
	await writeSessionLog(dup2Sid, dup2Events);
	const dup2Ctx = makeCtx({ id: 'ws-dup', title: '重复工作区', path: dupWs }, {
		[dup2Sid]: { events: dup2Events, cwd: dupWs, revision: 'r1', createdAt: Date.now() - 60000 }
	});
	const dup2Run = await _internals.runTidy(dup2Ctx, { preview: false });
	const dup2Row = dup2Run.value.workspaces[0].rows.find((row) => row.sessionId === dup2Sid);
	check('重复归档夹被合并成一个', fs.existsSync(path.join(dupWs, '重复2-dup00002')) && !fs.existsSync(path.join(dupWs, '重复2__dup00002')), fs.readdirSync(dupWs));
	check('两边的文件都在', fs.existsSync(path.join(dupWs, '重复2-dup00002', 'b.txt')) && fs.existsSync(path.join(dupWs, '重复2-dup00002', 'c.txt')));
	check('记了合并数量', dup2Row.merged >= 1, dup2Row.merged);

	console.log('旧版本留下的符号链接会被自动清除');
	const sid = 'session-aaaa1111-0000-0000-0000-000000000001';
	const legacyRel = path.join('legacy', 'old.txt');
	const legacyLink = path.join(workspace.path, legacyRel);
	await write(path.join(workspace.path, folderA, legacyRel), 'L');
	await fsp.mkdir(path.dirname(legacyLink), { recursive: true });
	await fsp.symlink(path.join('..', folderA, legacyRel), legacyLink);
	await writeSessionLog(sid, [toolCall(2, 'write', { file_path: legacyLink })]);
	await _internals.runTidy(ctx, { preview: false });
	check('符号链接被清除', !fs.existsSync(legacyLink) || !fs.lstatSync(legacyLink).isSymbolicLink(), fs.existsSync(legacyLink));
	check('转换后工作区仍没有任何链接', countSymlinks(workspace.path).length === 0, countSymlinks(workspace.path));
	check('日志已改写到归档文件', sessionLogText(sid).includes(path.join(folderA, legacyRel)), sessionLogText(sid).slice(-160));

	console.log('会话改名（事件路径）');
	await fsp.rm(path.join(TMP, 'home'), { recursive: true, force: true }); // 保留清单也没关系，这里顺便验证清单重建
	await writeSessionLog('session-aaaa1111-0000-0000-0000-000000000001', [
		toolCall(2, 'write', { file_path: path.join(workspace.path, '生成报告-aaaa1111', 'docs', 'report.md') })
	]);
	const renamed = await _internals.renameSessionArchive(ctx, 'session-aaaa1111-0000-0000-0000-000000000001', '季度复盘: 2026/Q1');
	check('改名返回 true', renamed === true, renamed);
	const folderB = path.join(workspace.path, '季度复盘_ 2026_Q1-aaaa1111');
	check('文件夹跟随改名', fs.existsSync(folderB), fs.readdirSync(workspace.path));
	check('旧文件夹消失', !fs.existsSync(path.join(workspace.path, folderA)));
	const logRenamed = sessionLogText('session-aaaa1111-0000-0000-0000-000000000001');
	check('改名后会话日志指向新归档夹', logRenamed.includes(path.join(folderB, 'docs', 'report.md')), logRenamed.slice(-200));
	check('改名后仍没有符号链接', countSymlinks(workspace.path).length === 0, countSymlinks(workspace.path));

	console.log('会话改名（只改了宿主里的标题，日志没新增事件）');
	const cacheDir = path.join(process.env.DSH_HOME, 'storages', 'session_projcache', 'sessions');
	await fsp.mkdir(cacheDir, { recursive: true });
	await write(path.join(cacheDir, 'session-aaaa1111-0000-0000-0000-000000000001.json'), JSON.stringify({
		version: 7,
		record: { rows: { title: { ver: 1, seq: 999, val: '改名后的会话' } } }
	}));
	const ctxNoTitle = makeCtx(workspace, {
		'session-aaaa1111-0000-0000-0000-000000000001': {
			events: [toolCall(2, 'write', { file_path: path.join(folderB, 'docs', 'report.md') })]
		},
		'session-bbbb2222-0000-0000-0000-000000000002': sessions['session-bbbb2222-0000-0000-0000-000000000002']
	});
	const renamedByRun = await _internals.runTidy(ctxNoTitle, { preview: false });
	const rowRenamed = renamedByRun.value.workspaces[0].rows.find((row) => row.sessionId.includes('aaaa1111'));
	const folderRenamed = path.join(workspace.path, '改名后的会话-aaaa1111');
	check('整理时按宿主最新标题改名', fs.existsSync(folderRenamed), fs.readdirSync(workspace.path));
	check('旧归档夹已消失', !fs.existsSync(folderB));
	check('行里记录了改名', rowRenamed.folder === '改名后的会话-aaaa1111', rowRenamed.folder);
	check('改名后目录里没有符号链接', countSymlinks(workspace.path).length === 0, countSymlinks(workspace.path));

	console.log('归档夹是真实文件（整体复制工作区后依然可读）');
	const moved = path.join(TMP, 'workspace-copy');
	await fsp.cp(workspace.path, moved, { recursive: true });
	check('复制后归档文件可读', fs.readFileSync(path.join(moved, '改名后的会话-aaaa1111', 'docs', 'report.md'), 'utf8') === 'A');
	check('复制后没有符号链接', countSymlinks(moved).length === 0);

	console.log('会话被 workspace mover 移到别的工区：归档夹跟着搬');
	const ws2 = { id: 'ws-2', path: path.join(TMP, 'workspace-2'), title: '第二个工作区' };
	await fsp.mkdir(ws2.path, { recursive: true });
	const sessionId = 'session-aaaa1111-0000-0000-0000-000000000001';
	const ctx2 = makeCtx([
		{ ...workspace, sessionIds: [] },
		{ ...ws2, sessionIds: [sessionId] }
	], {
		[sessionId]: {
			workspaceId: 'ws-2',
			cwd: ws2.path,
			revision: 9,
			events: [{ type: 'session/title', seq: 1, data: { title: '改名后的会话' } }]
		}
	});
	const folderC = '改名后的会话-aaaa1111';
	await writeSessionLog(sessionId, [
		toolCall(2, 'write', { file_path: path.join(workspace.path, folderC, 'docs', 'report.md') })
	]);

	const previewMoved = await _internals.runTidy(ctx2, { preview: true });
	const groupPreview = previewMoved.value.workspaces.find((g) => g.workspace.workspaceId === 'ws-2');
	check('预览识别跨工作区迁移', groupPreview.migrations.length === 1 && groupPreview.migrations[0].pending === true, groupPreview.migrations);
	check('预览不搬文件夹', fs.existsSync(path.join(workspace.path, folderC)));

	const migrated = await _internals.runTidy(ctx2, { preview: false });
	const groupWs2 = migrated.value.workspaces.find((g) => g.workspace.workspaceId === 'ws-2');
	const migRow = groupWs2.rows.find((row) => row.sessionId === sessionId);
	check('迁移被记录', groupWs2.migrations.length === 1 && groupWs2.migrations[0].moved === true, groupWs2.migrations);
	check('归档夹搬到新工作区', fs.existsSync(path.join(ws2.path, folderC, 'docs', 'report.md')), fs.readdirSync(ws2.path));
	check('旧工作区不再有归档夹', !fs.existsSync(path.join(workspace.path, folderC)), fs.readdirSync(workspace.path));
	check('迁移后旧工作区不留文件或链接', !fs.existsSync(outA) && countSymlinks(workspace.path).length === 0);
	const logMigrated = sessionLogText(sessionId);
	check('迁移后会话日志指向新工作区', logMigrated.includes(path.join(ws2.path, folderC, 'docs', 'report.md')), logMigrated.slice(-200));
	check('会话行标记迁移', !!(migRow && migRow.migration && migRow.migration.moved === true), migRow && migRow.migration);
	check('清单迁到新工作区', JSON.parse(fs.readFileSync(_internals.manifestPath('ws-2'), 'utf8')).sessions[sessionId] !== undefined);

	const again2 = await _internals.runTidy(ctx2, { preview: false });
	const groupAgain = again2.value.workspaces.find((g) => g.workspace.workspaceId === 'ws-2');
	check('重复执行不再迁移', groupAgain.migrations.length === 0, groupAgain.migrations);
	check('重复执行日志仍指向新工作区', sessionLogText(sessionId).includes(path.join(ws2.path, folderC, 'docs', 'report.md')));

	console.log('免审批根目录');
	const trustedCtx = {
		get(key) {
			if (key === 'workspaceRegistry') return { list: () => [{ id: 'w1', path: path.join(os.homedir(), 'AI', 'DSH工具依赖'), title: 'T', sessionIds: [] }] };
			if (key === 'sessionPersistence') return { list: async () => [] };
			if (key === 'approval') throw new Error('不该请求审批');
			return undefined;
		}
	};
	check('temp 工作区落在 ~/AI 内', _internals.tidyTrust(trustedCtx).trusted === true, _internals.tidyTrust(trustedCtx));
	const outsideCtx = {
		get(key) {
			if (key === 'workspaceRegistry') return { list: () => [{ id: 'w9', path: '/tmp', title: 'T', sessionIds: [] }] };
			return undefined;
		}
	};
	check('/tmp 工作区不算免审批', _internals.tidyTrust(outsideCtx).trusted === false);
	const tool = _internals.createAgentTools(trustedCtx).find((t) => t.name === 'workspace_session_tidy');
	const toolValue = await tool.execute({ mode: 'apply' }, { agent: { id: 'a' }, callId: 'c1' });
	check('apply 在免审批根目录内跳过审批', toolValue.approval === 'skipped-trusted-root', toolValue.approval);

	console.log('清理已归档会话');
	const archivedId = 'session-arch-0001';
	const sessionsRoot = path.join(process.env.DSH_HOME, 'sessions', '--proj--', archivedId);
	await write(path.join(sessionsRoot, 'session.v4.jsonl.zstd'), 'x'.repeat(2048));
	const cacheFile = path.join(process.env.DSH_HOME, 'storages', 'session_projcache', 'sessions', `${archivedId}.json`);
	await write(cacheFile, '{"title":"旧会话"}');
	const unarchived = [];
	const detached = [];
	const wsSessionIds = [archivedId];
	const archiveCtx = {
		get(key) {
			if (key === 'workspaceRegistry') {
				return {
					list: () => [{ id: 'ws-1', path: TMP, title: 'T', get sessionIds() { return wsSessionIds; }, detachSession: async (id) => { detached.push(id); const at = wsSessionIds.indexOf(id); if (at >= 0) wsSessionIds.splice(at, 1); } }],
					archivedSessionIds: new Set([archivedId]),
					unarchiveSession: async (id) => { unarchived.push(id); }
				};
			}
			if (key === 'agents') return { get: () => ({ status: 'idle' }) };
			return undefined;
		}
	};
	const archiveFolder = path.join(TMP, `旧会话-${shortId(archivedId)}`);
	await write(path.join(archiveFolder, 'out.txt'), 'archived output');
	const listed = await _internals.collectArchivedSessions(archiveCtx);
	check('列出已归档会话', listed.totals.count === 1 && listed.sessions[0].sessionId === archivedId, listed.totals);
	check('统计占用字节', listed.sessions[0].bytes >= 2048, listed.sessions[0].bytes);
	const purged = await _internals.purgeArchivedSessions(archiveCtx, { confirm: true });
	check('清理删除会话目录', !fs.existsSync(sessionsRoot));
	const trashed = path.join(process.env.DSH_HOME, '.tidy-trash');
	check('日志移入 tidy-trash（可恢复）', fs.existsSync(trashed) && fs.readdirSync(trashed).length === 1, fs.existsSync(trashed) ? fs.readdirSync(trashed) : []);
	check('清理删除投影缓存', !fs.existsSync(cacheFile));
	check('从归档集合摘除', unarchived.includes(archivedId), unarchived);
	check('从工作区记账里摘掉（否则会以未归档身份复活）', detached.includes(archivedId) && wsSessionIds.length === 0, { detached, wsSessionIds });
	check('报告释放字节', purged.freedBytes >= 2048 && purged.deleted.length === 1, purged);
	check('归档夹跟着进回收站', !fs.existsSync(archiveFolder) && purged.deleted[0].archives === 1, purged.deleted[0]);
	check('清单里不再留下被删会话', !Object.keys(JSON.parse(fs.readFileSync(_internals.manifestPath('ws-1'), 'utf8')).sessions).includes(archivedId));

	console.log('shell 产出的文件也归属该会话');
	const bashWs = path.join(TMP, 'bash-ws');
	const bashSession = 'session-bash1234-abcd';
	const bashFolder = path.join(bashWs, 'Bash 工区-bash1234');
	const bashNew = path.join(bashWs, 'out', 'jd', 'new.txt');
	const bashOld = path.join(bashWs, 'out', 'jd', 'old.txt');
	const bashDeep = path.join(bashWs, 'out', 'jd', 'sub', 'deep.txt');
	await write(bashNew, 'fresh');
	await write(bashOld, 'old');
	await write(bashDeep, 'deep');
	const epoch = new Date('2020-01-01T00:00:00Z');
	await fsp.utimes(bashOld, epoch, epoch);
	const bashEvents = [
		{ type: 'session/title', seq: 0, data: { title: 'Bash 工区' } },
		toolCall(1, 'bash', { command: 'mkdir -p out/jd && echo fresh > out/jd/new.txt' }),
		toolCall(2, 'bash', { command: "cat > out/jd/sub/deep.txt <<'EOF'\nhello\nEOF" }),
		toolCall(3, 'read', { file_path: bashOld })
	];
	await writeSessionLog(bashSession, bashEvents);
	const bashCtx = makeCtx({ id: 'ws-bash', title: 'Bash 工区', path: bashWs }, {
		[bashSession]: { events: bashEvents, cwd: bashWs, revision: 'b1', createdAt: Date.now() - 60000 }
	});
	const bashPlan = await _internals.runTidy(bashCtx, { preview: false });
	check('shell 写的文件被搬进归档夹', fs.existsSync(path.join(bashFolder, 'out', 'jd', 'new.txt')), bashPlan.workspaces?.[0]?.rows);
	check('多级目录里的文件也被认领', fs.existsSync(path.join(bashFolder, 'out', 'jd', 'sub', 'deep.txt')));
	check('会话开始前就存在的旧文件不动', fs.existsSync(bashOld));

	console.log('旧版本已归档、日志仍是旧路径');
	const repairWs = path.join(TMP, 'legacy-ws');
	const repairSession = 'session-1e9a0000-abcd';
	const repairTitle = '旧归档会话';
	const repairFolderName = `${repairTitle}-${shortId(repairSession)}`;
	const repairRel = path.join('项目制度解读', '旧文件.html');
	const repairOld = path.join(repairWs, repairRel);
	const repairArchived = path.join(repairWs, repairFolderName, repairRel);
	await write(repairArchived, '<html>archived</html>');
	const repairEvents = [
		{ type: 'session/title', seq: 0, data: { title: repairTitle } },
		toolCall(1, 'write', { file_path: repairOld })
	];
	await writeSessionLog(repairSession, repairEvents);
	const repairCtx = makeCtx({ id: 'ws-legacy', title: '旧归档', path: repairWs }, {
		[repairSession]: { events: repairEvents, cwd: repairWs, revision: 'l1', createdAt: Date.now() - 60000 }
	});
	await _internals.runTidy(repairCtx, { preview: false });
	const repairText = sessionLogText(repairSession);
	check('旧路径被改写到归档位置', repairText.includes(repairArchived), repairText.slice(-400));
	check('日志里不再保留旧路径', !repairText.includes(repairOld), repairText.slice(-400));
	const repairEntry = JSON.parse(fs.readFileSync(_internals.manifestPath('ws-legacy'), 'utf8')).sessions[repairSession] ?? {};
	check('清单补写了 links', Array.isArray(repairEntry.links) && repairEntry.links.some((link) => link.link === repairRel), repairEntry.links);
	check('对账版本已记录', repairEntry.refRepairVersion === _internals.REF_REPAIR_VERSION, repairEntry.refRepairVersion);

	console.log('嵌套遗留死链与失效相对链接被改写');
	const nestedWs = path.join(TMP, 'nested-ws');
	const nestedSession = 'session-2bbb0000-abcd';
	const nestedTitle = '嵌套遗留';
	const nestedFolderName = `${nestedTitle}-${shortId(nestedSession)}`;
	const nestedLegacySeg = `${nestedTitle}__${shortId(nestedSession)}`;
	const nestedRel = path.join('周报', '报告.xlsx');
	const nestedArchivedPy = path.join(nestedWs, nestedFolderName, 'proj', 'tool.py');
	const nestedArchivedXlsx = path.join(nestedWs, nestedFolderName, nestedRel);
	await write(nestedArchivedPy, 'tool');
	await write(nestedArchivedXlsx, 'xlsx');
	const nestedManifestPath = _internals.manifestPath('ws-nested');
	fs.mkdirSync(path.dirname(nestedManifestPath), { recursive: true });
	fs.writeFileSync(nestedManifestPath, JSON.stringify({
		version: 1,
		workspace: { id: 'ws-nested', path: nestedWs, title: '嵌套遗留' },
		sessions: { [nestedSession]: {
			title: nestedTitle,
			folder: nestedFolderName,
			files: [],
			ownedDirs: [],
			filesRoot: nestedWs,
			links: [
				{ link: `${nestedLegacySeg}/proj/tool.py`, rel: `${nestedLegacySeg}/proj/tool.py`, root: nestedWs },
				{ link: nestedRel, rel: nestedRel, root: nestedWs, converted: true }
			],
			refRepairVersion: _internals.REF_REPAIR_VERSION - 1
		} }
	}));
	const nestedEvents = [
		{ type: 'session/title', seq: 0, data: { title: nestedTitle } },
		toolCall(1, 'write', { file_path: path.join(nestedWs, nestedFolderName, nestedLegacySeg, 'proj', 'tool.py') }),
		{ type: 'assistant/message', seq: 2, data: { message: { role: 'assistant', content: [{ type: 'text', text: `[报告](<${nestedRel}>) 与 [快照](<${nestedRel}>)` }] } } }
	];
	await writeSessionLog(nestedSession, nestedEvents);
	const nestedCtx = makeCtx({ id: 'ws-nested', title: '嵌套遗留', path: nestedWs }, {
		[nestedSession]: { events: nestedEvents, cwd: nestedWs, revision: 'n1', createdAt: Date.now() - 60000 }
	});
	await _internals.runTidy(nestedCtx, { preview: false });
	const nestedText = sessionLogText(nestedSession);
	check('嵌套遗留死链改指归档平铺路径', nestedText.includes(nestedArchivedPy) && !nestedText.includes(nestedLegacySeg), nestedText.slice(-500));
	check('失效相对链接改成归档绝对路径', nestedText.includes(`<${nestedArchivedXlsx}>`), nestedText.slice(-500));
	check('相对链接旧写法不再保留', !nestedText.includes(`<${nestedRel}>`));
	const nestedEntry = JSON.parse(fs.readFileSync(nestedManifestPath, 'utf8')).sessions[nestedSession] ?? {};
	check('清单嵌套 rel 被修正', Array.isArray(nestedEntry.links) && nestedEntry.links.some((l) => l.link === path.join(nestedFolderName, 'proj', 'tool.py')), nestedEntry.links);

	console.log('会话搬到新工作区后，日志里旧工作区的路径也会改指');
	const crossOldWs = path.join(TMP, 'cross-old');
	const crossNewWs = path.join(TMP, 'cross-new');
	const crossSession = 'session-c0c00000-0000';
	const crossTitle = '跨区归档';
	const crossFolderName = `${crossTitle}-${shortId(crossSession)}`;
	const crossRel = '示例项目外部宣讲_6页.pptx';
	const crossArchived = path.join(crossNewWs, crossFolderName, crossRel);
	const crossOldPath = path.join(crossOldWs, crossRel);
	await write(crossArchived, 'pptx');
	const crossManifestPath = _internals.manifestPath('ws-cross-new');
	fs.mkdirSync(path.dirname(crossManifestPath), { recursive: true });
	fs.writeFileSync(crossManifestPath, JSON.stringify({
		version: 1,
		workspace: { id: 'ws-cross-new', path: crossNewWs, title: '跨区归档新' },
		sessions: { [crossSession]: {
			title: crossTitle,
			folder: crossFolderName,
			files: [],
			ownedDirs: [],
			filesRoot: crossNewWs,
			links: [],
			refRepairVersion: _internals.REF_REPAIR_VERSION - 1
		} }
	}));
	const crossEvents = [
		{ type: 'session/title', seq: 0, data: { title: crossTitle } },
		{ type: 'deliverables/presented', seq: 1, data: { files: [{ path: crossOldPath, description: '旧工作区的产物' }] } }
	];
	await writeSessionLog(crossSession, crossEvents);
	const crossCtx = makeCtx([
		{ id: 'ws-cross-old', title: '旧工作区', path: crossOldWs, sessionIds: [] },
		{ id: 'ws-cross-new', title: '跨区归档新', path: crossNewWs, sessionIds: [crossSession] }
	], {
		[crossSession]: { events: crossEvents, cwd: crossNewWs, revision: 'c1', createdAt: Date.now() - 60000 }
	});
	await _internals.runTidy(crossCtx, { preview: false });
	const crossText = sessionLogText(crossSession);
	check('旧工作区的死链改指新归档位置', crossText.includes(crossArchived), crossText.slice(-400));
	check('日志里不再保留旧工作区路径', !crossText.includes(crossOldPath), crossText.slice(-400));

	console.log('标签页打开但未运行：改名与整理照常进行');
	const openWs = path.join(TMP, 'open-ws');
	const openSession = 'session-0abc1234-0000';
	const openTitle = '原名称';
	const openFolder = `${openTitle}-${shortId(openSession)}`;
	const openRel = path.join('docs', 'a.md');
	await write(path.join(openWs, openFolder, openRel), 'open');
	const openEvents = [
		{ type: 'session/title', seq: 0, data: { title: openTitle } },
		toolCall(1, 'write', { file_path: path.join(openWs, openFolder, openRel) })
	];
	await writeSessionLog(openSession, openEvents);
	const openSet = new Set([openSession]);
	const openCtx = makeCtx({ id: 'ws-open', title: '打开态', path: openWs }, {
		[openSession]: { events: openEvents, cwd: openWs, revision: 'o1', createdAt: Date.now() - 60000 }
	}, openSet);
	const openRenamed = await _internals.renameSessionArchive(openCtx, openSession, '新名称');
	const openNewFolder = `新名称-${shortId(openSession)}`;
	check('打开状态下命名立即生效', openRenamed === true, openRenamed);
	check('归档夹已改名', fs.existsSync(path.join(openWs, openNewFolder)) && !fs.existsSync(path.join(openWs, openFolder)), fs.readdirSync(openWs));
	check('日志指向新归档夹', sessionLogText(openSession).includes(path.join(openWs, openNewFolder, openRel)), sessionLogText(openSession).slice(-200));

	console.log('子会话写出的文件归入父会话归档夹');
	const childWs = path.join(TMP, 'child-ws');
	const parentSession = 'session-cafe1111-0000';
	const childSession = 'cafe2222-0000';
	const parentTitle = '父会话';
	const childRel = path.join('项目文件', 'facts', '要点.md');
	const childAbs = path.join(childWs, childRel);
	await write(childAbs, '# 要点');
	const parentEvents = [{ type: 'session/title', seq: 0, data: { title: parentTitle } }];
	const childEvents = [
		{ type: 'session/title', seq: 0, data: { title: '子任务' } },
		toolCall(1, 'write', { file_path: childAbs })
	];
	await writeSessionLog(parentSession, parentEvents);
	await writeSessionLog(childSession, childEvents);
	const childCtx = makeCtx({ id: 'ws-child', title: '子会话工作区', path: childWs }, {
		[parentSession]: { events: parentEvents, cwd: childWs, revision: 'c1', createdAt: Date.now() - 60000 },
		[childSession]: {
			events: childEvents,
			cwd: childWs,
			revision: 'c2',
			createdAt: Date.now() - 30000,
			parentSession,
			origin: 'subagent',
			delegationDepth: 1
		}
	});
	const childResult = await _internals.runTidy(childCtx, { preview: false });
	const childFolder = `${parentTitle}-${shortId(parentSession)}`;
	const childArchived = path.join(childWs, childFolder, childRel);
	check('子会话文件进入父归档夹', fs.existsSync(childArchived), fs.readdirSync(childWs));
	check('工作区根部不再有子会话文件', !fs.existsSync(childAbs));
	const childManifest = JSON.parse(fs.readFileSync(_internals.manifestPath('ws-child'), 'utf8'));
	const childLinks = childManifest.sessions[parentSession]?.links ?? [];
	check('父清单登记了子会话文件', childLinks.some((link) => link.link === childRel), childLinks);
	check('子会话没有独立清单条目', !childManifest.sessions[childSession], Object.keys(childManifest.sessions));
	check('子会话日志改写到父归档夹', sessionLogText(childSession).includes(childArchived), sessionLogText(childSession).slice(-400));
	const parentRow = childResult.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === parentSession);
	check('父会话行记录了子会话数', parentRow?.childSessions === 1 && parentRow?.childFiles === 1, parentRow);

	console.log('子会话进行中时，父会话也推迟整理');
	const busyWs = path.join(TMP, 'busy-child-ws');
	const busyParent = 'session-busy1111-0000';
	const busyChild = 'busy2222-0000';
	const busyRel = path.join('项目文件', 'facts', '进行中.md');
	const busyAbs = path.join(busyWs, busyRel);
	await write(busyAbs, '# busy');
	const busyEvents = [{ type: 'session/title', seq: 0, data: { title: '忙碌父会话' } }];
	const busyChildEvents = [
		{ type: 'session/title', seq: 0, data: { title: '忙碌子任务' } },
		toolCall(1, 'write', { file_path: busyAbs })
	];
	await writeSessionLog(busyParent, busyEvents);
	await writeSessionLog(busyChild, busyChildEvents);
	const busyChildDef = {
		events: busyChildEvents,
		cwd: busyWs,
		revision: 'b2',
		createdAt: Date.now() - 30000,
		parentSession: busyParent,
		origin: 'subagent',
		delegationDepth: 1,
		running: true
	};
	const busyCtx = makeCtx({ id: 'ws-busy', title: '子会话进行中', path: busyWs }, {
		[busyParent]: { events: busyEvents, cwd: busyWs, revision: 'b1', createdAt: Date.now() - 60000 },
		[busyChild]: busyChildDef
	});
	await _internals.runTidy(busyCtx, { preview: false });
	check('子会话进行中时文件不动', fs.existsSync(busyAbs), fs.readdirSync(busyWs));
	check('子会话进行中时不建归档夹', !fs.existsSync(path.join(busyWs, `忙碌父会话-${shortId(busyParent)}`)), fs.readdirSync(busyWs));
	busyChildDef.running = false;
	await _internals.runTidy(busyCtx, { preview: false });
	check('子会话结束后再归档', fs.existsSync(path.join(busyWs, `忙碌父会话-${shortId(busyParent)}`, busyRel)), fs.readdirSync(busyWs));

	console.log('父会话已扫描后，子会话再写文件仍会归档');
	const lateWs = path.join(TMP, 'late-child-ws');
	const lateParent = 'session-late1111-0000';
	const lateChild = 'late2222-0000';
	const lateRel = path.join('项目文件', 'facts', '后来.md');
	const lateAbs = path.join(lateWs, lateRel);
	const lateParentEvents = [{ type: 'session/title', seq: 0, data: { title: '后来父会话' } }];
	const lateChildTitle = [{ type: 'session/title', seq: 0, data: { title: '后来子任务' } }];
	const lateChildDef = {
		events: lateChildTitle,
		cwd: lateWs,
		revision: 'l1',
		createdAt: Date.now() - 30000,
		parentSession: lateParent,
		origin: 'subagent',
		delegationDepth: 1
	};
	const lateCtx = makeCtx({ id: 'ws-late', title: '后来归档', path: lateWs }, {
		[lateParent]: { events: lateParentEvents, cwd: lateWs, revision: 'l0', createdAt: Date.now() - 60000 },
		[lateChild]: lateChildDef
	});
	await _internals.runTidy(lateCtx, { preview: false });
	await write(lateAbs, '# 后来');
	const lateChildDef2 = {
		...lateChildDef,
		revision: 'l2',
		events: [...lateChildTitle, toolCall(2, 'write', { file_path: lateAbs })]
	};
	const lateCtx2 = makeCtx({ id: 'ws-late', title: '后来归档', path: lateWs }, {
		[lateParent]: { events: lateParentEvents, cwd: lateWs, revision: 'l0', createdAt: Date.now() - 60000 },
		[lateChild]: lateChildDef2
	});
	const lateResult = await _internals.runTidy(lateCtx2, { preview: false });
	const lateFolder = `后来父会话-${shortId(lateParent)}`;
	check('父会话已扫描后子会话新文件仍归入归档夹', fs.existsSync(path.join(lateWs, lateFolder, lateRel)), fs.readdirSync(lateWs));
	const lateRow = lateResult.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === lateParent);
	check('重新扫描统计到子会话文件', lateRow?.childFiles === 1, lateRow);

	console.log('pip install --target 目录也会归档');
	const pipWs = path.join(TMP, 'pip-ws');
	const pipSession = 'session-pip1111-0000';
	const pipRel = path.join('项目', '.pylib', 'yaml', '__init__.py');
	const pipAbs = path.join(pipWs, pipRel);
	await write(pipAbs, '# dependency');
	await write(path.join(pipWs, '项目', '.pylib', 'yaml', '__pycache__', 'x.pyc'), 'junk');
	const pipCommand = `cd "${pipWs}" && python3 -m pip install --quiet --target ./项目/.pylib pyyaml`;
	const pipEvents = [
		{ type: 'session/title', seq: 0, data: { title: 'pip 目标' } },
		toolCall(1, 'bash', { command: pipCommand })
	];
	await writeSessionLog(pipSession, pipEvents);
	const pipCtx = makeCtx({ id: 'ws-pip', title: 'pip 目标', path: pipWs }, {
		[pipSession]: { events: pipEvents, cwd: pipWs, revision: 'p1', createdAt: Date.now() - 30000 }
	});
	await _internals.runTidy(pipCtx, { preview: false });
	const pipFolder = `pip 目标-${shortId(pipSession)}`;
	check('pip --target 的依赖文件进入归档夹', fs.existsSync(path.join(pipWs, pipFolder, pipRel)), fs.readdirSync(pipWs));
	check('pip --target 的根部目录被清掉', !fs.existsSync(path.join(pipWs, '项目')), fs.readdirSync(pipWs));

	console.log('pdftotext 位置参数输出也会归档');
	const pdfWs = path.join(TMP, 'pdf-ws');
	const pdfSession = 'session-pdf1111-0000';
	const pdfRel = 'video_script.txt';
	await write(path.join(pdfWs, pdfRel), 'extracted text');
	const pdfCommand = `cd "${pdfWs}" && pdftotext -layout in.pdf video_script.txt`;
	const pdfEvents = [
		{ type: 'session/title', seq: 0, data: { title: 'PDF 转文本' } },
		toolCall(1, 'bash', { command: pdfCommand })
	];
	await writeSessionLog(pdfSession, pdfEvents);
	const pdfCtx = makeCtx({ id: 'ws-pdf', title: 'PDF 转文本', path: pdfWs }, {
		[pdfSession]: { events: pdfEvents, cwd: pdfWs, revision: 'p1', createdAt: Date.now() - 30000 }
	});
	await _internals.runTidy(pdfCtx, { preview: false });
	const pdfFolder = `PDF 转文本-${shortId(pdfSession)}`;
	check('pdftotext 输出进入归档夹', fs.existsSync(path.join(pdfWs, pdfFolder, pdfRel)), fs.readdirSync(pdfWs));
	check('pdftotext 根部残留被清掉', !fs.existsSync(path.join(pdfWs, pdfRel)), fs.readdirSync(pdfWs));

	console.log('日志中绝对路径的根目录产物也会归档');
	const refWs = path.join(TMP, 'ref-ws');
	const refSession = 'session-ref1111-0000';
	const refRel = 'extracted.txt';
	const refAbs = path.join(refWs, refRel);
	await write(refAbs, 'script output');
	const refEvents = [
		{ type: 'session/title', seq: 0, data: { title: '脚本提取' } },
		{ type: 'assistant/message', seq: 1, data: { message: { role: 'assistant', content: [{ type: 'text', text: `输出到 ${refAbs}` }] } } }
	];
	await writeSessionLog(refSession, refEvents);
	const refCtx = makeCtx({ id: 'ws-ref', title: '脚本提取', path: refWs }, {
		[refSession]: { events: refEvents, cwd: refWs, revision: 'r1', createdAt: Date.now() - 30000 }
	});
	await _internals.runTidy(refCtx, { preview: false });
	const refFolder = `脚本提取-${shortId(refSession)}`;
	check('日志引用且新建的根目录文件进入归档夹', fs.existsSync(path.join(refWs, refFolder, refRel)), fs.readdirSync(refWs));
	check('根目录引用文件残留被清掉', !fs.existsSync(refAbs), fs.readdirSync(refWs));

	console.log('shell 命令里只出现相对文件名也会归档');
	const relWs = path.join(TMP, 'relname-ws');
	const relSession = 'session-rel1111-0000';
	const relFile = '练习卷.html';
	const relPath = path.join(relWs, relFile);
	await write(relPath, '<html>worksheet</html>');
	const relEvents = [
		{ type: 'session/title', seq: 0, data: { title: '相对名脚本' } },
		toolCall(1, 'bash', { command: `cd "${relWs}" && python3 - <<'PY'\ns = open('${relFile}', encoding='utf-8').read()\nopen('${relFile}', 'w', encoding='utf-8').write(s)\nPY` })
	];
	await writeSessionLog(relSession, relEvents);
	const relCtx = makeCtx({ id: 'ws-rel', title: '相对名脚本', path: relWs }, {
		[relSession]: { events: relEvents, cwd: relWs, revision: 'x1', createdAt: Date.now() - 30000 }
	});
	await _internals.runTidy(relCtx, { preview: false });
	const relFolder = `相对名脚本-${shortId(relSession)}`;
	check('shell 命令提到相对文件名时认领根目录文件', fs.existsSync(path.join(relWs, relFolder, relFile)), fs.readdirSync(relWs));

	console.log('工作区根部的临时缓存目录会被收进回收站');
	const junkWs = path.join(TMP, 'junk-ws');
	const junkSession = 'session-junk1111-0000';
	await write(path.join(junkWs, 'report.md'), '# report');
	await write(path.join(junkWs, '__pycache__', 'mod.cpython-312.pyc'), 'pyc');
	await write(path.join(junkWs, '_chrome_profile', 'Default', 'Cookies'), 'cookie');
	await write(path.join(junkWs, 'keep.txt'), 'important');
	const junkEvents = [
		{ type: 'session/title', seq: 0, data: { title: '缓存清理' } },
		toolCall(1, 'write', { file_path: 'report.md' })
	];
	await writeSessionLog(junkSession, junkEvents);
	const junkCtx = makeCtx({ id: 'ws-junk', title: '缓存清理', path: junkWs }, {
		[junkSession]: { events: junkEvents, cwd: junkWs, revision: 'j1', createdAt: Date.now() - 30000 }
	});
	const junkResult = await _internals.runTidy(junkCtx, { preview: false, junkCoolMs: 0 });
	check('根部的 __pycache__ 被收走', !fs.existsSync(path.join(junkWs, '__pycache__')), fs.readdirSync(junkWs));
	check('根部的 _chrome_profile 被收走', !fs.existsSync(path.join(junkWs, '_chrome_profile')), fs.readdirSync(junkWs));
	check('回收站里能找回它们', fs.existsSync(path.join(TMP, 'home', '.tidy-trash')) && fs.readdirSync(path.join(TMP, 'home', '.tidy-trash')).some((d) => d.startsWith('root-junk-')), fs.readdirSync(path.join(TMP, 'home', '.tidy-trash')));
	check('普通文件不受影响', fs.existsSync(path.join(junkWs, 'keep.txt')), fs.readdirSync(junkWs));
	check('统计里报告收走的数量', (junkResult.value.totals.rootJunk ?? 0) >= 2, junkResult.value.totals.rootJunk);

	console.log('Office 工具的无主解包/渲染/抽图临时目录收进回收站');
	const officeWs = path.join(TMP, 'office-temp-ws');
	const officeSession = 'session-offi1111-0000';
	await write(path.join(officeWs, 'tpl_unpack', '[Content_Types].xml'), '<?xml version="1.0"?><Types/>');
	await write(path.join(officeWs, 'tpl_unpack', '_rels', '.rels'), '<Relationships/>');
	await write(path.join(officeWs, 'tpl_unpack', 'ppt', 'slides', 'slide1.xml'), '<slide/>');
	await write(path.join(officeWs, 'tpl_render', 'manifest.json'), JSON.stringify({ schemaVersion: 1, rasterEngine: 'libreoffice', inputPath: '/somewhere/模板.pptx', sourceSha256: 'abc', images: [] }));
	await write(path.join(officeWs, 'tpl_render', 'page-0001.png'), 'png');
	await write(path.join(officeWs, 'logo_check', 'image5.png'), 'png');
	await write(path.join(officeWs, 'logo_check', 'image9.png'), 'png');
	await write(path.join(officeWs, 'not_temp', 'manifest.json'), JSON.stringify({ name: 'real-project', version: '1.0' }));
	await write(path.join(officeWs, 'not_temp', 'main.py'), 'print(1)');
	await write(path.join(officeWs, 'mixed_media', 'image1.png'), 'png');
	await write(path.join(officeWs, 'mixed_media', 'README.md'), 'keep me');
	const officeEvents = [
		{ type: 'session/title', seq: 0, data: { title: '模板检查' } },
		toolCall(1, 'write', { file_path: 'notes.md' })
	];
	await writeSessionLog(officeSession, officeEvents);
	const officeCtx = makeCtx({ id: 'ws-office', title: '模板检查', path: officeWs }, {
		[officeSession]: { events: officeEvents, cwd: officeWs, revision: 'o1', createdAt: Date.now() - 30000 }
	});
	const officeResult = await _internals.runTidy(officeCtx, { preview: false, junkCoolMs: 0 });
	check('OOXML 解包目录被收走', !fs.existsSync(path.join(officeWs, 'tpl_unpack')), fs.readdirSync(officeWs));
	check('渲染输出目录被收走', !fs.existsSync(path.join(officeWs, 'tpl_render')), fs.readdirSync(officeWs));
	check('媒体抽图目录被收走', !fs.existsSync(path.join(officeWs, 'logo_check')), fs.readdirSync(officeWs));
	check('普通项目目录（manifest 无渲染特征）不动', fs.existsSync(path.join(officeWs, 'not_temp', 'main.py')), fs.readdirSync(officeWs));
	check('混有说明文件的图片目录不动', fs.existsSync(path.join(officeWs, 'mixed_media', 'README.md')), fs.readdirSync(officeWs));
	check('统计计入这三类临时目录', (officeResult.value.totals.rootJunk ?? 0) >= 3, officeResult.value.totals.rootJunk);

	console.log('目录被 mv 改名后仍归档');
	const mvWs = path.join(TMP, 'mv-ws');
	const mvSession = 'session-mv1111-0000';
	await write(path.join(mvWs, 'old', 'a.md'), 'renamed content');
	await fsp.rename(path.join(mvWs, 'old'), path.join(mvWs, 'new'));
	const mvEvents = [
		{ type: 'session/title', seq: 0, data: { title: '改名目录会话' } },
		toolCall(1, 'bash', { command: `cd "${mvWs}" && mv old new` })
	];
	await writeSessionLog(mvSession, mvEvents);
	const mvCtx = makeCtx({ id: 'ws-mv', title: '改名目录会话', path: mvWs }, {
		[mvSession]: { events: mvEvents, cwd: mvWs, revision: 'm1', createdAt: Date.now() - 30000 }
	});
	const mvResult = await _internals.runTidy(mvCtx, { preview: false });
	const mvRow = mvResult.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === mvSession);
	const mvFolder = `改名目录会话-${shortId(mvSession)}`;
	check('改名后的目录文件进入归档夹', fs.existsSync(path.join(mvWs, mvFolder, 'new', 'a.md')), fs.readdirSync(mvWs));
	check('改名后的根部目录被清掉', !fs.existsSync(path.join(mvWs, 'new')), fs.readdirSync(mvWs));
	check('改名目录记录了移动数', mvRow?.moved >= 1, mvRow);

	console.log('mv 文件进已有目录只收该文件');
	const intoWs = path.join(TMP, 'mv-into-ws');
	const intoSession = 'session-mv2222-0000';
	await write(path.join(intoWs, 'target', 'keep.md'), 'keep');
	await write(path.join(intoWs, 'a.md'), 'moved file');
	await fsp.rename(path.join(intoWs, 'a.md'), path.join(intoWs, 'target', 'a.md'));
	const intoEvents = [
		{ type: 'session/title', seq: 0, data: { title: '移入目录会话' } },
		toolCall(1, 'bash', { command: `cd "${intoWs}" && mv a.md target/` })
	];
	await writeSessionLog(intoSession, intoEvents);
	const intoCtx = makeCtx({ id: 'ws-mv-into', title: '移入目录会话', path: intoWs }, {
		[intoSession]: { events: intoEvents, cwd: intoWs, revision: 'm1', createdAt: Date.now() - 30000 }
	});
	await _internals.runTidy(intoCtx, { preview: false });
	const intoFolder = `移入目录会话-${shortId(intoSession)}`;
	check('移入目录的文件进入归档夹', fs.existsSync(path.join(intoWs, intoFolder, 'target', 'a.md')), fs.readdirSync(intoWs));
	check('目录里原有的文件不被吸走', fs.existsSync(path.join(intoWs, 'target', 'keep.md')), fs.readdirSync(intoWs));
	check('归档夹里没有原有文件', !fs.existsSync(path.join(intoWs, intoFolder, 'target', 'keep.md')), fs.readdirSync(path.join(intoWs, intoFolder, 'target')));

	console.log('cp 文件进已有目录只收该文件');
	const cpWs = path.join(TMP, 'cp-into-ws');
	const cpSession = 'session-cp3333-0000';
	await write(path.join(cpWs, 'target', 'keep.md'), 'keep');
	await write(path.join(cpWs, 'target', 'a.md'), 'copied file');
	const cpEvents = [
		{ type: 'session/title', seq: 0, data: { title: '复制进目录会话' } },
		toolCall(1, 'bash', { command: `cd "${cpWs}" && cp a.md target/` })
	];
	await writeSessionLog(cpSession, cpEvents);
	const cpCtx = makeCtx({ id: 'ws-cp-into', title: '复制进目录会话', path: cpWs }, {
		[cpSession]: { events: cpEvents, cwd: cpWs, revision: 'c1', createdAt: Date.now() - 30000 }
	});
	await _internals.runTidy(cpCtx, { preview: false });
	const cpFolder = `复制进目录会话-${shortId(cpSession)}`;
	check('复制进目录的文件进入归档夹', fs.existsSync(path.join(cpWs, cpFolder, 'target', 'a.md')), fs.readdirSync(cpWs));
	check('复制时目录里原有文件不被吸走', fs.existsSync(path.join(cpWs, 'target', 'keep.md')), fs.readdirSync(cpWs));

	console.log('会话只建空目录时清理掉');
	const emptyWs = path.join(TMP, 'empty-ws');
	const emptySession = 'session-empty1111-0000';
	const emptyDir = path.join(emptyWs, 'doc_check');
	await fsp.mkdir(emptyDir, { recursive: true });
	const emptyEvents = [
		{ type: 'session/title', seq: 0, data: { title: '空目录会话' } },
		toolCall(1, 'bash', { command: `cd "${emptyWs}" && mkdir -p doc_check` })
	];
	await writeSessionLog(emptySession, emptyEvents);
	const emptyCtx = makeCtx({ id: 'ws-empty', title: '空目录会话', path: emptyWs }, {
		[emptySession]: { events: emptyEvents, cwd: emptyWs, revision: 'e1', createdAt: Date.now() - 30000 }
	});
	const emptyResult = await _internals.runTidy(emptyCtx, { preview: false });
	const emptyRow = emptyResult.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === emptySession);
	check('空目录被清理', !fs.existsSync(emptyDir), fs.readdirSync(emptyWs));
	check('空目录不会建归档夹', !fs.existsSync(path.join(emptyWs, `空目录会话-${shortId(emptySession)}`)), fs.readdirSync(emptyWs));
	check('空目录清理数量被记录', emptyRow?.cleanedDirs === 1, emptyRow);

	console.log('同名项目目录补收');
	const dirWs = path.join(TMP, 'dir-ws');
	const dirSession = 'session-dir1111-0000';
	const dirBaseRel = path.join('项目', 'base.txt');
	await write(path.join(dirWs, dirBaseRel), 'base');
	const dirEvents = [
		{ type: 'session/title', seq: 0, data: { title: '项目会话' } },
		toolCall(1, 'write', { file_path: path.join(dirWs, dirBaseRel) })
	];
	await writeSessionLog(dirSession, dirEvents);
	const dirCtx = makeCtx({ id: 'ws-dir', title: '项目会话', path: dirWs }, {
		[dirSession]: { events: dirEvents, cwd: dirWs, revision: 'd1', createdAt: Date.now() - 30000 }
	});
	await _internals.runTidy(dirCtx, { preview: false });
	const dirFolder = `项目会话-${shortId(dirSession)}`;
	const dirExtraRel = path.join('项目', 'sources', 'extra.py');
	await write(path.join(dirWs, dirExtraRel), '# 外部输入但属于同一项目目录');
	const dirPreview = await _internals.runTidy(dirCtx, { preview: true });
	const dirRow = dirPreview.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === dirSession);
	check('preview 把同名目录里的未归档文件列出来', dirRow?.files?.includes(dirExtraRel), dirRow?.files);
	const dirApply = await _internals.runTidy(dirCtx, { preview: false });
	const dirRow2 = dirApply.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === dirSession);
	check('同名目录的未归档文件被补收', fs.existsSync(path.join(dirWs, dirFolder, dirExtraRel)), fs.readdirSync(path.join(dirWs, dirFolder, '项目')));
	check('根部同名目录被收干净', !fs.existsSync(path.join(dirWs, '项目')), fs.readdirSync(dirWs));
	check('补收数量被记录', dirRow2?.adopted === 1, dirRow2);
	// 搬走的文件必须从清单里清掉，否则下次预览又会把它们当成待整理
	const dirManifestAfter = JSON.parse(await fsp.readFile(_internals.manifestPath('ws-dir'), 'utf8'));
	check('搬走后清单不再保留该文件', !(dirManifestAfter.sessions[dirSession]?.files ?? []).includes(dirExtraRel), dirManifestAfter.sessions[dirSession]?.files);
	const dirRecheck = await _internals.runTidy(dirCtx, { preview: true });
	const dirRow3 = dirRecheck.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === dirSession);
	check('再次预览不再重复列出已归档文件', (dirRow3?.files ?? []).length === 0, dirRow3?.files);

	// 其它会话已经认领的文件，即使放在同名目录里也不能被吸走
	const foreignRel = path.join('项目', 'foreign.txt');
	const dirManifestFile = _internals.manifestPath('ws-dir');
	const dirManifest = JSON.parse(await fsp.readFile(dirManifestFile, 'utf8'));
	dirManifest.sessions['session-foreign-0000'] = { title: '其它会话', links: [{ link: foreignRel, rel: foreignRel }] };
	await write(dirManifestFile, JSON.stringify(dirManifest, null, 2));
	await write(path.join(dirWs, foreignRel), 'other session file');
	const foreignPreview = await _internals.runTidy(dirCtx, { preview: true });
	const foreignRow = foreignPreview.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === dirSession);
	check('其它会话的文件不被补收', !foreignRow?.files?.includes(foreignRel), foreignRow?.files);
	const foreignApply = await _internals.runTidy(dirCtx, { preview: false });
	check('其它会话的文件留在原处', fs.existsSync(path.join(dirWs, foreignRel)), fs.readdirSync(dirWs));
	void foreignApply;

	// 压缩包解出的文件带着包内旧时间戳（如 1980-01-01）；父目录在会话期间被写入过，
	// 就必须按会话产物补收，否则同名目录永远收不干净。
	const zipRel = path.join('项目', 'tmpl', 'ppt', '[Content_Types].xml');
	await write(path.join(dirWs, zipRel), '<Types/>');
	const zipParentRel = path.join('项目', 'tmpl', 'ppt');
	const oldStamp = new Date('1980-01-01T00:00:00Z');
	fs.utimesSync(path.join(dirWs, zipRel), oldStamp, oldStamp);
	const zipPreview = await _internals.runTidy(dirCtx, { preview: true });
	const zipRow = zipPreview.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === dirSession);
	check('包内旧时间戳的解包文件被列出（父目录是会话产物）', zipRow?.files?.includes(zipRel), zipRow?.files);
	await _internals.runTidy(dirCtx, { preview: false });
	check('包内旧时间戳的解包文件被补收', fs.existsSync(path.join(dirWs, dirFolder, zipRel)), fs.readdirSync(path.join(dirWs, dirFolder, zipParentRel)));
	check('根部解包目录被收干净', !fs.existsSync(path.join(dirWs, '项目', 'tmpl')), fs.readdirSync(path.join(dirWs, '项目')));

	// 旧会话早已结束，清单里的扫描时间停在过去；另一个会话后来在同名目录里写新文件，
	// 不能被旧会话的「补收」当成自己的遗留物偷走。
	console.log('不补收旧会话同名目录里别的新文件');
	const stealWs = path.join(TMP, 'steal-ws');
	const oldSession = 'session-old4444-0000';
	const liveSession = 'session-live5555-0000';
	const stealBaseRel = path.join('work', 'base.txt');
	await write(path.join(stealWs, stealBaseRel), 'base');
	const oldEvents = [
		{ type: 'session/title', seq: 0, data: { title: '旧会话' } },
		toolCall(1, 'write', { file_path: path.join(stealWs, stealBaseRel) })
	];
	await writeSessionLog(oldSession, oldEvents);
	const stealCtx = makeCtx({ id: 'ws-steal', title: '旧会话工作区', path: stealWs }, {
		[oldSession]: { events: oldEvents, cwd: stealWs, revision: 's1', createdAt: Date.now() - 60000 }
	});
	await _internals.runTidy(stealCtx, { preview: false });
	const oldFolder = `旧会话-${shortId(oldSession)}`;
	check('旧会话自己的文件先归档', fs.existsSync(path.join(stealWs, oldFolder, stealBaseRel)), fs.readdirSync(path.join(stealWs, oldFolder, 'work')));
	// 另一个（仍在运行的）会话后来在同一个 work/ 目录里继续写脚本。
	const liveRel = path.join('work', 'new', 'script.py');
	await write(path.join(stealWs, liveRel), '# 别人的新文件');
	const future = new Date(Date.now() + 30 * 60 * 1000);
	fs.utimesSync(path.join(stealWs, liveRel), future, future);
	const liveEvents = [
		{ type: 'session/title', seq: 0, data: { title: '运行中会话' } },
		toolCall(1, 'write', { file_path: path.join(stealWs, liveRel) })
	];
	await writeSessionLog(liveSession, liveEvents);
	const liveCtx = makeCtx({ id: 'ws-steal', title: '旧会话工作区', path: stealWs }, {
		[oldSession]: { events: oldEvents, cwd: stealWs, revision: 's1', createdAt: Date.now() - 60000 },
		[liveSession]: { events: liveEvents, cwd: stealWs, revision: 'l1', createdAt: Date.now() - 30000, running: true }
	});
	const stealPreview = await _internals.runTidy(liveCtx, { preview: true });
	const stealRow = stealPreview.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === oldSession);
	check('preview 不把他人的新文件算作旧会话待整理', !(stealRow?.files ?? []).includes(liveRel), stealRow?.files);
	await _internals.runTidy(liveCtx, { preview: false });
	check('他人的新文件留在原处', fs.existsSync(path.join(stealWs, liveRel)), fs.readdirSync(path.join(stealWs, 'work')));
	check('旧会话归档夹里没有他人的新文件', !fs.existsSync(path.join(stealWs, oldFolder, liveRel)), fs.readdirSync(path.join(stealWs, oldFolder, 'work')));

	// 会话早期 `mkdir -p work` 认领了整个目录；多年后别的会话在同目录下写的新文件
	// 不能被这个目录认领吸走（目录认领必须卡会话时间窗上界）。
	console.log('目录认领只收会话时间窗内的文件');
	const claimWs = path.join(TMP, 'claim-ws');
	const claimSession = 'session-claim777-0000';
	const lateSession = 'session-late888-0000';
	const t0 = Date.now() - 2 * 60 * 60 * 1000;
	const claimEvents = [
		{ type: 'session/title', seq: 0, time: t0, data: { title: '目录认领会话' } },
		toolCall(1, 'bash', { command: 'mkdir -p work' }, t0),
		toolCall(2, 'write', { file_path: path.join(claimWs, 'work', 'own.txt') }, t0 + 60000)
	];
	await write(path.join(claimWs, 'work', 'own.txt'), 'own');
	fs.utimesSync(path.join(claimWs, 'work', 'own.txt'), new Date(t0 + 60000), new Date(t0 + 60000));
	await write(path.join(claimWs, 'work', 'late.txt'), 'other session later');
	await writeSessionLog(claimSession, claimEvents);
	const lateEvents = [
		{ type: 'session/title', seq: 0, time: Date.now(), data: { title: '后来的会话' } },
		toolCall(1, 'write', { file_path: path.join(claimWs, 'work', 'late.txt') }, Date.now())
	];
	await writeSessionLog(lateSession, lateEvents);
	const claimCtx = makeCtx({ id: 'ws-claim', title: '目录认领工作区', path: claimWs }, {
		[claimSession]: { events: claimEvents, cwd: claimWs, revision: 'c1', createdAt: t0 },
		[lateSession]: { events: lateEvents, cwd: claimWs, revision: 'l1', createdAt: Date.now() }
	});
	const claimPreview = await _internals.runTidy(claimCtx, { preview: true });
	const claimRow = claimPreview.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === claimSession);
	check('目录认领包含会话期间写的文件', (claimRow?.files ?? []).includes(path.join('work', 'own.txt')), claimRow?.files);
	check('目录认领不含会话结束后的新文件', !(claimRow?.files ?? []).includes(path.join('work', 'late.txt')), claimRow?.files);
	await _internals.runTidy(claimCtx, { preview: false });
	check('会话期间的文件进了归档夹', fs.existsSync(path.join(claimWs, `目录认领会话-${shortId(claimSession)}`, 'work', 'own.txt')), fs.readdirSync(claimWs));
	check('别人的新文件没有被认领会话吸走', !fs.existsSync(path.join(claimWs, `目录认领会话-${shortId(claimSession)}`, 'work', 'late.txt')), fs.readdirSync(path.join(claimWs, `目录认领会话-${shortId(claimSession)}`, 'work')));

	console.log('工作区改名预检');
	const renameWs = path.join(TMP, 'rename-ws');
	await write(path.join(renameWs, 'a.txt'), 'a');
	const renameEntity = { id: 'ws-rename', title: '改名工作区', path: renameWs, sessionIds: [], mutate() { throw new Error('dry-run 不应改注册表'); } };
	const renameRegistry = { get: (id) => id === 'ws-rename' ? renameEntity : undefined, list: () => [renameEntity] };
	const renamePersistence = { list: async () => [], tracker: new Map() };
	const renameCtx = {
		get: (key) => key === 'workspaceRegistry' ? renameRegistry : key === 'sessionPersistence' ? renamePersistence : key === 'sessions' ? { get: () => undefined } : undefined,
		workspaceRegistry: renameRegistry,
		sessionPersistence: renamePersistence
	};
	const renameDry = await _internals.renameWorkspaceFolder(renameCtx, { workspaceId: 'ws-rename', newName: '改名后', dryRun: true });
	check('改名预检返回计划', renameDry?.ok === true && renameDry.value?.dryRun === true && renameDry.value.to === path.join(TMP, '改名后'), renameDry);
	check('改名预检不移动目录', fs.existsSync(renameWs) && !fs.existsSync(path.join(TMP, '改名后')), fs.readdirSync(TMP));
	const renameBad = await _internals.renameWorkspaceFolder(renameCtx, { workspaceId: 'ws-rename', newName: 'a/b', dryRun: true });
	check('改名拒绝非法文件夹名', renameBad?.ok === false && renameBad.error?.code === 'bad-request', renameBad);

	console.log('改名预检缺失文件');
	const missingFile = path.join(renameWs, 'gone.docx');
	const missingCtx = makeCtx(
		{ id: 'ws-missing', path: renameWs, title: '缺失文件' },
		{ 'session-9999aaaa-0000': { events: [{ type: 'deliverables/presented', data: { files: [{ path: missingFile }] } }] } }
	);
	const missingList = await _internals.collectMissingWorkspaceReferences(missingCtx, ['session-9999aaaa-0000'], renameWs, renameWs);
	check('缺失产物被预检发现', missingList.length === 1 && missingList[0].rel === 'gone.docx', missingList);

	console.log('空闲的打开会话照常整理；运行中的会话推迟');
	const deferOpenWs = path.join(TMP, 'opened-ws');
	const deferOpenSession = 'session-open99-0000';
	await write(path.join(deferOpenWs, 'deliver', 'a.md'), 'open session output');
	const deferOpenEvents = [
		{ type: 'session/title', seq: 0, data: { title: '打开的会话' } },
		toolCall(1, 'write', { file_path: path.join(deferOpenWs, 'deliver', 'a.md'), content: 'x' })
	];
	await writeSessionLog(deferOpenSession, deferOpenEvents);
	const deferRunningCtx = makeCtx({ id: 'ws-defer-run', title: '运行中会话', path: deferOpenWs }, {
		[deferOpenSession]: { events: deferOpenEvents, cwd: deferOpenWs, revision: 'o1', createdAt: Date.now() - 30000, running: true }
	}, new Set([deferOpenSession]));
	const deferRunning = await _internals.runTidy(deferRunningCtx, { preview: false });
	const deferRunningRow = deferRunning.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === deferOpenSession);
	check('运行中的会话被推迟', deferRunningRow?.status === 'skipped' && deferRunningRow?.running === true, deferRunningRow);
	check('推迟时文件留在原位', fs.existsSync(path.join(deferOpenWs, 'deliver', 'a.md')), fs.readdirSync(deferOpenWs));
	const deferOpenCtx = makeCtx({ id: 'ws-defer-open', title: '打开的会话', path: deferOpenWs }, {
		[deferOpenSession]: { events: deferOpenEvents, cwd: deferOpenWs, revision: 'o1', createdAt: Date.now() - 30000 }
	}, new Set([deferOpenSession]));
	const deferOpen = await _internals.runTidy(deferOpenCtx, { preview: false });
	const deferOpenRow = deferOpen.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === deferOpenSession);
	const deferOpenFolder = `打开的会话-${shortId(deferOpenSession)}`;
	check('空闲的打开会话照常归档', fs.existsSync(path.join(deferOpenWs, deferOpenFolder, 'deliver', 'a.md')), fs.readdirSync(deferOpenWs));
	check('空闲整理记录了移动数', deferOpenRow?.moved >= 1, deferOpenRow);

	console.log('遗留项目目录归位');
	const strayWs = path.join(TMP, 'stray-ws');
	const straySession = 'session-9f9f0000-1111';
	const strayDirName = '1109 指标三级映射';
	const strayFile = path.join(strayDirName, 'build', 'make.py');
	const strayOut = path.join(strayDirName, '指标映射表.xlsx');
	const strayJunk = path.join(strayDirName, '.dsh-office.ABCdef', 'r01', 'page-0001.png');
	await write(path.join(strayWs, strayFile), 'print(1)');
	await write(path.join(strayWs, strayOut), 'xlsx');
	await write(path.join(strayWs, strayJunk), 'png');
	const strayEvents = [
		{ type: 'session/title', seq: 0, data: { title: '指标三级映射' } },
		{ type: 'message', seq: 1, data: { role: 'user', content: [{ type: 'text', text: `处理 ${path.join(strayWs, strayDirName)} 里的指标` }] } },
		toolCall(2, 'bash', { command: `cd "${path.join(strayWs, strayDirName)}" && python3 build/make.py` })
	];
	await writeSessionLog(straySession, strayEvents);
	const strayCtx = makeCtx({ id: 'ws-stray', title: '遗留目录', path: strayWs }, {
		[straySession]: { events: strayEvents, cwd: strayWs, revision: 's1', createdAt: Date.now() - 120000 }
	});
	const strayFolder = `指标三级映射-${shortId(straySession)}`;
	const strayPreview = await _internals.runTidy(strayCtx, { preview: true });
	const strayRow = strayPreview.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === straySession);
	check('preview 认领遗留项目目录', strayRow?.files?.includes(strayFile) && strayRow?.files?.includes(strayOut), strayRow?.files);
	const strayApply = await _internals.runTidy(strayCtx, { preview: false });
	const strayRow2 = strayApply.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === straySession);
	check('遗留目录被搬进归档夹', fs.existsSync(path.join(strayWs, strayFolder, strayFile)) && fs.existsSync(path.join(strayWs, strayFolder, strayOut)), fs.readdirSync(strayWs));
	check('根部遗留目录被收干净', !fs.existsSync(path.join(strayWs, strayDirName)), fs.readdirSync(strayWs));
	check('渲染临时目录不归档并被清掉', !fs.existsSync(path.join(strayWs, strayFolder, '.dsh-office.ABCdef')), fs.readdirSync(path.join(strayWs, strayFolder)));
	const strayManifest = JSON.parse(await fsp.readFile(_internals.manifestPath('ws-stray'), 'utf8'));
	check('遗留目录归属不再长期缓存在清单里（旧认领会失效重算）', !strayManifest.dirClaims?.[strayDirName], strayManifest.dirClaims);
	check('搬走后归档夹名符合会话标题-id', fs.existsSync(path.join(strayWs, strayFolder)) && strayRow2?.folder === strayFolder, strayRow2?.folder);

	console.log('长会话末尾创建的目录也能被认领');
	// 长会话的事件文本可以到十几 MB，文本收集有上限；顺序收会把「末尾才 mkdir 的目录」整段丢掉
	const longWs = path.join(TMP, 'long-ws');
	const longSession = 'session-10n60000-2222';
	const longDirName = 'tmp-heic';
	const longFile = path.join(longDirName, 'IMG_0001.jpg');
	await write(path.join(longWs, longFile), 'jpg');
	const filler = 'x'.repeat(900000);
	const longEvents = [{ type: 'session/title', seq: 0, data: { title: '长会话与临时目录' } }];
	for (let index = 1; index <= 6; index += 1) {
		longEvents.push({ type: 'message', seq: index, time: Date.now() - 600000 + index * 1000, data: { role: 'assistant', content: [{ type: 'text', text: filler }] } });
	}
	longEvents.push(toolCall(7, 'bash', { command: `mkdir -p "${path.join(longWs, longDirName)}" && sips -s format jpeg -Z 2048 in.heic --out "${path.join(longWs, longFile)}"` }));
	await writeSessionLog(longSession, longEvents);
	const longCtx = makeCtx({ id: 'ws-long', title: '长会话', path: longWs }, {
		[longSession]: { events: longEvents, cwd: longWs, revision: 'l1', createdAt: Date.now() - 900000 }
	});
	const longFolder = `长会话与临时目录-${shortId(longSession)}`;
	const longPreview = await _internals.runTidy(longCtx, { preview: true });
	const longRow = longPreview.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === longSession);
	check('长会话尾部创建的目录被认领', longRow?.files?.includes(longFile), longRow?.files);
	await _internals.runTidy(longCtx, { preview: false });
	check('长会话尾部目录被搬进归档夹', fs.existsSync(path.join(longWs, longFolder, longFile)) && !fs.existsSync(path.join(longWs, longDirName)), fs.readdirSync(longWs));

	console.log('孤儿（父会话已删除）子会话的产物归档');
	const orphanWs = path.join(TMP, 'orphan-ws');
	const orphanRoot = 'session-0rr0r000-0000';
	const orphanA = 'aaaa1111-0000-0000-0000-000000000001';
	const orphanB = 'bbbb2222-0000-0000-0000-000000000002';
	await write(path.join(orphanWs, 'review', 'README.md'), 'readme');
	await write(path.join(orphanWs, 'review', 'findings-meta.md'), 'meta');
	await write(path.join(orphanWs, 'review', 'findings-flow.md'), 'flow');
	await write(path.join(orphanWs, 'review', '审查结论.md'), 'parent output');
	const orphanAEvents = [
		{ type: 'session/title', seq: 0, data: { title: '京东脚本元数据安全审查' } },
		toolCall(1, 'write', { file_path: 'review/README.md', content: 'x' }),
		toolCall(2, 'write', { file_path: 'review/findings-meta.md', content: 'x' })
	];
	const orphanBEvents = [
		{ type: 'session/title', seq: 0, data: { title: '京东评价脚本状态机审查' } },
		toolCall(1, 'write', { file_path: 'review/findings-flow.md', content: 'x' })
	];
	await writeSessionLog(orphanA, orphanAEvents);
	await writeSessionLog(orphanB, orphanBEvents);
	const orphanCreated = Date.now() - 300000;
	const orphanCtx = makeCtx({ id: 'ws-orphan', title: '孤儿会话', path: orphanWs }, {
		[orphanA]: { events: orphanAEvents, cwd: orphanWs, revision: 'a1', createdAt: orphanCreated, parentSession: orphanRoot, origin: 'subagent', delegationDepth: 1 },
		[orphanB]: { events: orphanBEvents, cwd: orphanWs, revision: 'b1', createdAt: orphanCreated + 60000, parentSession: orphanRoot, origin: 'subagent', delegationDepth: 1 }
	});
	const orphanFolder = `京东脚本元数据安全审查-${shortId(orphanRoot)}`;
	const orphanPreview = await _internals.runTidy(orphanCtx, { preview: true });
	const orphanPreviewRow = orphanPreview.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === orphanRoot);
	check('孤儿组预览列出全部目录产物', orphanPreviewRow?.files?.length === 4 && orphanPreviewRow?.files?.includes(`review${path.sep}审查结论.md`), orphanPreviewRow?.files);
	const orphanApply = await _internals.runTidy(orphanCtx, { preview: false });
	const orphanRow = orphanApply.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === orphanRoot);
	check('孤儿组产物进入归档夹', fs.existsSync(path.join(orphanWs, orphanFolder, 'review', 'README.md')) && fs.existsSync(path.join(orphanWs, orphanFolder, 'review', '审查结论.md')), fs.readdirSync(orphanWs));
	check('根部遗留 review 目录被收干净', !fs.existsSync(path.join(orphanWs, 'review')), fs.readdirSync(orphanWs));
	check('归档夹名用最早子会话标题+根会话 id', orphanRow?.folder === orphanFolder && fs.existsSync(path.join(orphanWs, orphanFolder)), orphanRow?.folder);
	const orphanManifest = JSON.parse(await fsp.readFile(_internals.manifestPath('ws-orphan'), 'utf8'));
	check('清单记下孤儿成员', Array.isArray(orphanManifest.sessions?.[orphanRoot]?.orphanMembers) && orphanManifest.sessions[orphanRoot].orphanMembers.length === 2, orphanManifest.sessions?.[orphanRoot]);
	const orphanLog = sessionLogText(orphanA);
	check('子会话日志路径被改写到归档夹', orphanLog.includes(orphanFolder) && !orphanLog.includes(`"${path.join(orphanWs, 'review', 'README.md')}"`), orphanLog.slice(0, 200));

	console.log('脚本写出的根目录文件归档');
	const scriptWs = path.join(TMP, 'script-ws');
	const scriptSession = 'session-script-0000';
	await write(path.join(scriptWs, 'wps-e2e-result.json'), '{"ok":true}');
	const scriptEvents = [
		{ type: 'session/title', seq: 0, data: { title: '连接WPS在线文档MCP实现输出' } },
		toolCall(1, 'write', { file_path: '/tmp/wps-e2e.mjs', content: "fs.writeFileSync(path.join(process.cwd(), 'wps-e2e-result.json'), '{}');\n" }),
		toolCall(2, 'bash', { command: 'node /tmp/wps-e2e.mjs' })
	];
	await writeSessionLog(scriptSession, scriptEvents);
	const scriptCtx = makeCtx({ id: 'ws-script', title: '脚本产物', path: scriptWs }, {
		[scriptSession]: { events: scriptEvents, cwd: scriptWs, revision: 'w1', createdAt: Date.now() - 60000 }
	});
	const scriptFolder = `连接WPS在线文档MCP实现输出-${shortId(scriptSession)}`;
	const scriptPreview = await _internals.runTidy(scriptCtx, { preview: true });
	const scriptPreviewRow = scriptPreview.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === scriptSession);
	check('脚本内容里的相对文件名被认领', scriptPreviewRow?.files?.includes('wps-e2e-result.json'), scriptPreviewRow?.files);
	const scriptApply = await _internals.runTidy(scriptCtx, { preview: false });
	check('脚本写出的根文件被归档', fs.existsSync(path.join(scriptWs, scriptFolder, 'wps-e2e-result.json')), fs.readdirSync(scriptWs));
	check('根部散文件被收走', !fs.existsSync(path.join(scriptWs, 'wps-e2e-result.json')), fs.readdirSync(scriptWs));

	console.log('日期后缀的项目目录不被当成归档夹');
	const dateWs = path.join(TMP, 'date-ws');
	const dateSession = 'session-ea97c1db-0000';
	const dateDirName = '项目评分表-20261125';
	const dateScript = path.join(dateDirName, 'build_scores.py');
	const dateXlsx = path.join(dateDirName, '示例项目 评分标准.xlsx');
	await write(path.join(dateWs, dateScript), 'print(1)');
	await write(path.join(dateWs, dateXlsx), 'xlsx');
	const dateEvents = [
		{ type: 'session/title', seq: 0, data: { title: '项目评分表整理' } },
		toolCall(1, 'write', { file_path: path.join(dateWs, dateScript), content: 'print(1)' }),
		toolCall(2, 'bash', { command: `cd "${path.join(dateWs, dateDirName)}" && python3 build_scores.py` })
	];
	await writeSessionLog(dateSession, dateEvents);
	const dateCtx = makeCtx({ id: 'ws-date', title: '日期后缀', path: dateWs }, {
		[dateSession]: { events: dateEvents, cwd: dateWs, revision: 'd1', createdAt: Date.now() - 120000 }
	});
	const dateFolder = `项目评分表整理-${shortId(dateSession)}`;
	const datePreview = await _internals.runTidy(dateCtx, { preview: true });
	const dateRow = datePreview.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === dateSession);
	check('日期后缀目录不再被当成归档夹', dateRow?.files?.includes(dateScript), dateRow?.files);
	const dateApply = await _internals.runTidy(dateCtx, { preview: false });
	check('日期后缀目录被搬进会话归档夹', fs.existsSync(path.join(dateWs, dateFolder, dateScript)) && fs.existsSync(path.join(dateWs, dateFolder, dateXlsx)), fs.readdirSync(dateWs));
	check('根部日期后缀目录被收干净', !fs.existsSync(path.join(dateWs, dateDirName)), fs.readdirSync(dateWs));


	console.log('ptc-dispatch 嵌套调用：跨工作区写手的目录也能认领');
	const extWs = path.join(TMP, 'ext-ws');
	const otherWs = path.join(TMP, 'other-ws');
	const extSession = 'session-e0e00001-0001';
	const foreignSession = 'session-f0f00002-0002';
	const demoSub = path.join(extWs, 'check-demo', 'sub');
	const demoA = path.join(demoSub, 'a.txt');
	const demoB = path.join(demoSub, 'b.txt');
	await write(demoA, 'aaa');
	await write(demoB, 'bbb');
	await fsp.mkdir(otherWs, { recursive: true });
	const ptcBase = Date.now() - 60000;
	await fsp.utimes(demoB, new Date(ptcBase + 30), new Date(ptcBase + 30));
	const ptcEvents = [
		{ type: 'session', cwd: extWs },
		{ type: 'session/title', seq: 0, data: { title: '跨区写手' } },
		{ type: 'tool/ptc-dispatch', seq: 1, time: ptcBase, data: { name: 'write', arguments: { file_path: demoA, content: 'aaa' }, meta: { cwd: extWs } } },
		{ type: 'tool/ptc-dispatch', seq: 2, time: ptcBase + 25, data: { name: 'bash', arguments: { command: 'python3 make.py' }, meta: { cwd: extWs } } }
	];
	await writeSessionLog(extSession, [{ type: 'session', cwd: extWs }, { type: 'session/title', seq: 0, data: { title: '本区空会话' } }]);
	await writeSessionLog(foreignSession, ptcEvents);
	const ptcCtx = makeCtx([
		{ id: 'ws-ext', title: '跨区目标区', path: extWs, sessionIds: [extSession] },
		{ id: 'ws-other', title: '写手原区', path: otherWs, sessionIds: [foreignSession] }
	], {
		[extSession]: { events: [{ type: 'session', cwd: extWs }, { type: 'session/title', seq: 0, data: { title: '本区空会话' } }], cwd: extWs, revision: 'e1', createdAt: ptcBase - 1000 },
		[foreignSession]: { events: ptcEvents, cwd: otherWs, revision: 'f1', createdAt: ptcBase - 2000 }
	});
	const ptcFolder = `跨区写手-${shortId(foreignSession)}`;
	const ptcPreview = await _internals.runTidy(ptcCtx, { preview: true, workspaceId: 'ws-ext' });
	const ptcRow = ptcPreview.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === foreignSession);
	check('嵌套 write 与时间兜底命中跨区目录', ptcRow?.files?.includes(path.join('check-demo', 'sub', 'a.txt')) && ptcRow?.files?.includes(path.join('check-demo', 'sub', 'b.txt')), ptcRow?.files);
	const ptcApply = await _internals.runTidy(ptcCtx, { preview: false, workspaceId: 'ws-ext' });
	check('跨区写手的目录被收进目标工作区归档夹', fs.existsSync(path.join(extWs, ptcFolder, 'check-demo', 'sub', 'a.txt')) && fs.existsSync(path.join(extWs, ptcFolder, 'check-demo', 'sub', 'b.txt')), fs.readdirSync(extWs));
	const ptcFull = await _internals.runTidy(ptcCtx, { preview: false });
	check('全量整理成功', ptcFull.ok === true, ptcFull);
	check('全量整理不会把跨区归档搬回会话原工作区', fs.existsSync(path.join(extWs, ptcFolder, 'check-demo', 'sub', 'a.txt')) && !fs.existsSync(path.join(otherWs, ptcFolder)), fs.readdirSync(otherWs));
	const ptcExtManifest = JSON.parse(await fsp.readFile(_internals.manifestPath('ws-ext'), 'utf8'));
	check('跨区扫描条目带 foreign 标记并留在目标工作区清单', ptcExtManifest.sessions?.[foreignSession]?.foreign === true && ptcExtManifest.sessions?.[foreignSession]?.folder === ptcFolder, ptcExtManifest.sessions?.[foreignSession]);
	const ptcAgain = await _internals.runTidy(ptcCtx, { preview: true });
	const ptcRowAgain = ptcAgain.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === foreignSession);
	check('再次预览无需重扫跨区会话且仍是干净状态', ptcRowAgain && ptcRowAgain.status === 'clean' && !ptcRowAgain.error, ptcRowAgain);
	check('跨区归档仍在原处', fs.existsSync(path.join(extWs, ptcFolder, 'check-demo', 'sub', 'b.txt')) && !fs.existsSync(path.join(otherWs, ptcFolder)), fs.readdirSync(otherWs));

	console.log('目录被旧会话提过：以真实写入时间为准');
	const ovWs = path.join(TMP, 'ov-ws');
	const ovOldSession = 'session-a0a00001-0001';
	const ovNewSession = 'session-b0b00002-0002';
	const ovWork = path.join(ovWs, 'work');
	const ovFinal = path.join(ovWork, 'sub', 'final.py');
	await write(ovFinal, 'print(2)');
	const ovBase = Date.now() - 60000;
	await fsp.utimes(ovFinal, new Date(ovBase + 30), new Date(ovBase + 30));
	// 归属逻辑取 mtime 与 birthtime 的较大者作为文件出现时间。macOS 的 utimes 会把 birthtime 一起改掉，
	// Linux 则不会，所以以真实 stat 结果为准安排会话时间，避免测试依赖平台行为。
	const ovStat = await fsp.stat(ovFinal);
	const ovAppear = Math.max(ovStat.mtimeMs, ovStat.birthtimeMs);
	const ovEvents = {
		[ovOldSession]: { cwd: ovWs, revision: 'o1', createdAt: ovAppear - 3600000 - 1000, events: [
			{ type: 'session', cwd: ovWs },
			{ type: 'session/title', seq: 0, data: { title: '很早以前' } },
			toolCall(1, 'bash', { command: `ls -la "${ovWork}"` }, ovAppear - 3600000)
		] },
		[ovNewSession]: { cwd: ovWs, revision: 'n1', createdAt: ovAppear - 5000, events: [
			{ type: 'session', cwd: ovWs },
			{ type: 'session/title', seq: 0, data: { title: '最近构建' } },
			toolCall(1, 'bash', { command: 'node build.js' }, ovAppear - 1000)
		] }
	};
	for (const [id, def] of Object.entries(ovEvents)) await writeSessionLog(id, def.events);
	// 预置一份过期的 dirClaims（指向一个不存在的旧会话）：旧缓存不得再压制新证据
	await fsp.mkdir(path.join(process.env.DSH_HOME, 'session-output'), { recursive: true });
	await write(path.join(process.env.DSH_HOME, 'session-output', 'ws-ov.json'), JSON.stringify({ version: 1, workspace: { id: 'ws-ov', path: ovWs, title: '时间证据' }, dirClaims: { work: 'session-zzzz0000-0000' }, sessions: {} }));
	const ovCtx = makeCtx({ id: 'ws-ov', title: '时间证据', path: ovWs }, ovEvents);
	const ovFolder = `最近构建-${shortId(ovNewSession)}`;
	const ovPreview = await _internals.runTidy(ovCtx, { preview: true });
	const ovRows = ovPreview.value?.workspaces?.[0]?.rows ?? [];
	const ovRowNew = ovRows.find((row) => row.sessionId === ovNewSession);
	const ovRowOld = ovRows.find((row) => row.sessionId === ovOldSession);
	check('旧会话提到过目录也不抢新写入的文件', Boolean(ovRowNew?.files?.includes(path.join('work', 'sub', 'final.py'))) && !ovRowOld?.files?.includes(path.join('work', 'sub', 'final.py')), { newRow: ovRowNew?.files, oldRow: ovRowOld?.files });
	const ovApply = await _internals.runTidy(ovCtx, { preview: false });
	const ovManifest = JSON.parse(await fsp.readFile(_internals.manifestPath('ws-ov'), 'utf8'));
	check('旧 dirClaims 失效且文件归到新会话归档夹', fs.existsSync(path.join(ovWs, ovFolder, 'work', 'sub', 'final.py')) && Object.keys(ovManifest.dirClaims ?? {}).length === 0, { dirClaims: ovManifest.dirClaims, top: fs.readdirSync(ovWs) });

	console.log('根部出现的已归档重复副本会被清理');
	const ddWs = path.join(TMP, 'dup-ws');
	const ddSession = 'session-d0d00001-0001';
	const ddRel = path.join('proj', 'a.txt');
	const ddFile = path.join(ddWs, ddRel);
	await write(ddFile, 'same-bytes');
	const ddEvents = [
		{ type: 'session', cwd: ddWs },
		{ type: 'session/title', seq: 0, data: { title: '重复副本测试' } },
		toolCall(1, 'write', { file_path: ddFile, content: 'same-bytes' }, Date.now() - 60000)
	];
	await writeSessionLog(ddSession, ddEvents);
	const ddCtx = makeCtx({ id: 'ws-dup', title: '重复副本', path: ddWs }, { [ddSession]: { events: ddEvents, cwd: ddWs, revision: 'u1', createdAt: Date.now() - 120000 } });
	const ddFolder = `重复副本测试-${shortId(ddSession)}`;
	const ddFirst = await _internals.runTidy(ddCtx, { preview: false });
	check('首轮归档成功', fs.existsSync(path.join(ddWs, ddFolder, ddRel)) && !fs.existsSync(ddFile), ddFirst.value?.workspaces?.[0]?.rows?.[0]);
	await write(ddFile, 'same-bytes');
	const ddPreview = await _internals.runTidy(ddCtx, { preview: true });
	const ddRowP = ddPreview.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === ddSession);
	check('预览报告已归档重复副本', (ddRowP?.duplicatesPending ?? 0) === 1 && fs.existsSync(ddFile), ddRowP);
	const ddApply = await _internals.runTidy(ddCtx, { preview: false });
	const ddRowA = ddApply.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === ddSession);
	check('正式整理清理根副本并保留归档副本', !fs.existsSync(path.join(ddWs, 'proj')) && fs.existsSync(path.join(ddWs, ddFolder, ddRel)) && (ddRowA?.cleanedDuplicates ?? 0) === 1, ddRowA);

	console.log('已注册的嵌套工作区根不会被父工作区整理');
	const nnOuterWs = path.join(TMP, 'nest-outer');
	const nnInnerWs = path.join(nnOuterWs, 'inner');
	const nestOuterSession = 'session-0a0a0001-0001';
	const nestInnerSession = 'session-0b0b0002-0002';
	const nnInnerFile = path.join(nnInnerWs, '_work', 'a.txt');
	await write(nnInnerFile, 'nested');
	const nestInnerEvents = [
		{ type: 'session', cwd: nnInnerWs },
		{ type: 'session/title', seq: 0, data: { title: '嵌套区会话' } },
		toolCall(1, 'write', { file_path: nnInnerFile, content: 'nested' }, Date.now() - 60000)
	];
	const nestOuterEvents = [{ type: 'session', cwd: nnOuterWs }, { type: 'session/title', seq: 0, data: { title: '外层会话' } }];
	await writeSessionLog(nestOuterSession, nestOuterEvents);
	await writeSessionLog(nestInnerSession, nestInnerEvents);
	const nnCtx = makeCtx([
		{ id: 'ws-nest-outer', title: '嵌套外层', path: nnOuterWs, sessionIds: [nestOuterSession] },
		{ id: 'ws-nest-inner', title: '嵌套内层', path: nnInnerWs, sessionIds: [nestInnerSession] }
	], {
		[nestOuterSession]: { events: nestOuterEvents, cwd: nnOuterWs, revision: 'x1', createdAt: Date.now() - 120000 },
		[nestInnerSession]: { events: nestInnerEvents, cwd: nnInnerWs, revision: 'y1', createdAt: Date.now() - 120000 }
	});
	const nnApply = await _internals.runTidy(nnCtx, { preview: false, workspaceId: 'ws-nest-outer' });
	const nnOuterRow = nnApply.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === nestOuterSession);
	check('父工作区整理不碰嵌套工作区根', fs.existsSync(nnInnerFile) && !fs.existsSync(path.join(nnOuterWs, `外层会话-${shortId(nestOuterSession)}`)) && (nnOuterRow?.files?.length ?? 0) === 0, { files: nnOuterRow?.files, outer: fs.readdirSync(nnOuterWs) });

	console.log('归档后残留的悬空缓存链接也会清掉');
	const symWs = path.join(TMP, 'sym-ws');
	const symSession = 'session-e0e00003-0003';
	const symDir = path.join(symWs, 'symproj');
	const symFile = path.join(symDir, 'a.txt');
	await write(symFile, 'x');
	await fsp.mkdir(path.join(symDir, 'tmp', 'cache'), { recursive: true });
	await fsp.symlink('missing-target', path.join(symDir, 'tmp', 'cache', 'old-link'));
	const symEvents = [
		{ type: 'session', cwd: symWs },
		{ type: 'session/title', seq: 0, data: { title: '悬空链接测试' } },
		toolCall(1, 'write', { file_path: symFile, content: 'x' }, Date.now() - 60000),
		toolCall(2, 'bash', { command: `cd "${symDir}" && ln -sf missing-target tmp/cache/old-link` }, Date.now() - 59000)
	];
	await writeSessionLog(symSession, symEvents);
	const symCtx = makeCtx({ id: 'ws-sym', title: '悬空链接', path: symWs }, { [symSession]: { events: symEvents, cwd: symWs, revision: 's1', createdAt: Date.now() - 120000 } });
	const symFolder = `悬空链接测试-${shortId(symSession)}`;
	await _internals.runTidy(symCtx, { preview: false });
	check('归档后根部目录干净、归档文件保留', fs.existsSync(path.join(symWs, symFolder, 'symproj', 'a.txt')) && !fs.existsSync(symDir), fs.readdirSync(symWs));

	console.log('只建目录且只剩悬空链接时也会清掉');
	const onlyWs = path.join(TMP, 'only-ws');
	const onlySession = 'session-e0e00004-0004';
	const onlyDir = path.join(onlyWs, 'junkonly');
	await fsp.mkdir(path.join(onlyDir, 'cache'), { recursive: true });
	await fsp.symlink('missing-target', path.join(onlyDir, 'cache', 'dead-link'));
	const onlyEvents = [
		{ type: 'session', cwd: onlyWs },
		{ type: 'session/title', seq: 0, data: { title: '只建目录测试' } },
		toolCall(1, 'bash', { command: `mkdir -p "${onlyDir}/cache" && ln -sf missing-target "${onlyDir}/cache/dead-link"` }, Date.now() - 60000)
	];
	await writeSessionLog(onlySession, onlyEvents);
	const onlyCtx = makeCtx({ id: 'ws-only', title: '只建目录', path: onlyWs }, { [onlySession]: { events: onlyEvents, cwd: onlyWs, revision: 's1', createdAt: Date.now() - 120000 } });
	await _internals.runTidy(onlyCtx, { preview: false });
	check('根部空壳目录被清掉', !fs.existsSync(onlyDir), fs.readdirSync(onlyWs));

	console.log('DSH v3 工作区（path 迁入 environments）端到端');
	const v3WsA = path.join(TMP, 'v3ws-alpha');
	const v3WsB = path.join(TMP, 'v3ws-beta');
	await write(path.join(v3WsA, 'marker-a.txt'), 'alpha');
	await write(path.join(v3WsB, 'marker-b.txt'), 'beta');
	const v3Handlers = new Map();
	const v3Tools = new Map();
	const v3Disposers = [];
	const v3Logs = [];
	const v3EnvCalls = [];
	const v3Envs = new Map();
	const v3Entities = [
		{ id: 'ws-v3-alpha', title: 'V3 甲', dir: v3WsA },
		{ id: 'ws-v3-beta', title: 'V3 乙', dir: v3WsB }
	].map((ws) => {
		const envId = 'env-' + ws.id;
		v3Envs.set(envId, { id: envId, resources: [{ kind: 'dir', path: ws.dir }], createdAt: 1, updatedAt: 1 });
		const record = { id: ws.id, title: ws.title, defaultEnvironmentId: envId, sessionIds: [] };
		return {
			id: ws.id,
			record,
			defaultEnvironmentId: envId,
			get title() { return record.title; },
			get sessionIds() { return record.sessionIds; },
			async setTitle(name) { record.title = name; },
			async mutate(fn) {
				const next = fn({ ...record });
				if ('path' in next) throw new Error('workspace ' + ws.id + ' still has its version 2 record');
				Object.assign(record, next);
			},
			async attachSession(id) { if (!record.sessionIds.includes(id)) record.sessionIds.push(id); },
			async detachSession(id) { record.sessionIds = record.sessionIds.filter((item) => item !== id); }
		};
	});
	const v3Registry = {
		headers: new Map(),
		archivedSessionIds: new Set(),
		list: () => v3Entities,
		get: (id) => v3Entities.find((item) => item.id === id),
		environments: {
			get: (id) => v3Envs.get(id),
			mainDirectory: (id) => v3Envs.get(id)?.resources?.[0]?.path,
			async setResources(id, resources) {
				if (!Array.isArray(resources) || resources.length === 0) throw new Error('resources must be non-empty');
				for (const resource of resources) {
					if (resource?.kind !== 'dir' || typeof resource.path !== 'string' || !fs.existsSync(resource.path)) throw new Error('invalid environment resource: ' + JSON.stringify(resource));
				}
				const env = v3Envs.get(id);
				if (!env) throw new Error('unknown environment ' + id);
				v3EnvCalls.push({ id, resources: resources.map((item) => ({ ...item })) });
				env.resources = resources.map((item) => ({ ...item }));
			}
		}
	};
	const v3Persistence = { root: path.join(process.env.DSH_HOME, 'sessions'), compression: 'zstd', list: async () => [], tracker: new Map() };
	const v3Ctx = {
		workspaceRegistry: v3Registry,
		sessionPersistence: v3Persistence,
		connection: { rpc: { handle(channel, dispatch) { v3Handlers.set(channel, dispatch); return () => {}; } } },
		webServer: {},
		tools: { register(tool) { v3Tools.set(tool.name, tool); } },
		get(key) { return this[key]; },
		inject(deps, cb) { if (deps.length === 1 && deps[0] === 'agents') return () => {}; cb(v3Ctx); return () => {}; },
		on() { return () => {}; },
		effect(fn) { const dispose = fn(); if (typeof dispose === 'function') v3Disposers.push(dispose); return dispose; },
		logger: { info() {}, warn(...args) { v3Logs.push(args.join(' ')); }, error(...args) { v3Logs.push(args.join(' ')); }, debug() {} }
	};
	const undefinedPaths = (value, base = '$', seen = new Set(), found = []) => {
		if (value === null || typeof value !== 'object') return found;
		if (seen.has(value)) return found;
		seen.add(value);
		if (Array.isArray(value)) { value.forEach((item, index) => undefinedPaths(item, base + '[' + index + ']', seen, found)); return found; }
		for (const key of Object.keys(value)) {
			if (value[key] === undefined) found.push(base + '.' + key);
			else undefinedPaths(value[key], base + '.' + key, seen, found);
		}
		return found;
	};
	try {
		pluginApply(v3Ctx);
		const tidy = v3Handlers.get(PLUGIN_CHANNEL);
		const mover = v3Handlers.get('/workspace-mover');
		check('v3 注册表下挂载出两个 RPC 通道', typeof tidy === 'function' && typeof mover === 'function', [...v3Handlers.keys()]);
		check('v3 注册表下 mover_list_sessions 工具已注册', v3Tools.has('mover_list_sessions'), [...v3Tools.keys()]);

		const v3List = await tidy('tidy.workspaceList', {});
		check('v3 注册表下 tidy.workspaceList 列出工作区', v3List?.ok === true && v3List.value?.items?.length === 2, v3List);
		check('v3 注册表下 tidy.workspaceList 的 path 来自 environments', v3List?.value?.items?.some((item) => item.workspaceId === 'ws-v3-alpha' && item.path === v3WsA) && v3List?.value?.items?.some((item) => item.workspaceId === 'ws-v3-beta' && item.path === v3WsB), v3List?.value?.items);
		check('tidy.workspaceList 返回值无显式 undefined', undefinedPaths(v3List).length === 0, undefinedPaths(v3List));

		const v3MoverList = await mover('mover.workspaces', {});
		check('v3 注册表下 mover.workspaces 返回工作区且 path 正确', v3MoverList?.ok === true && v3MoverList.value?.items?.length === 2 && v3MoverList.value.items.every((item) => typeof item.path === 'string' && item.path.length > 0), v3MoverList);
		check('mover.workspaces 返回值无显式 undefined（原 lossless JSON 报错点）', undefinedPaths(v3MoverList).length === 0, undefinedPaths(v3MoverList));

		// 一键清除备份：dryRun 不落盘；真实清理只删符合备份命名规则的普通文件，目录里的其它文件保留
		const testBackupDir = path.join(process.env.DSH_HOME, 'workspace-mover', 'backups');
		fs.mkdirSync(testBackupDir, { recursive: true });
		const testBackups = [
			['session-bk-a.1700000000001.zstd', 'a'.repeat(100)],
			[`session-bk-a.1700000000002-2.${'e'.repeat(64)}.zstd`, 'b'.repeat(60)],
			[`session-bk-b.1700000000003.${'0'.repeat(64)}.zstd`, 'c'.repeat(30)]
		];
		for (const [name, body] of testBackups) fs.writeFileSync(path.join(testBackupDir, name), body);
		fs.writeFileSync(path.join(testBackupDir, 'keep-me.txt'), 'not a backup');
		const expectedBackupBytes = testBackups.reduce((sum, [, body]) => sum + Buffer.byteLength(body), 0);
		const clearPreview = await mover('mover.backups.clear', { dryRun: true });
		check('mover.backups.clear dryRun 统计组数/份数/字节且不删文件', clearPreview?.ok === true && clearPreview.value?.deleted === 3 && clearPreview.value?.groups === 2 && clearPreview.value?.freedBytes === expectedBackupBytes && clearPreview.value?.failed === 0 && testBackups.every(([name]) => fs.existsSync(path.join(testBackupDir, name))), clearPreview);
		const clearRun = await mover('mover.backups.clear', {});
		check('mover.backups.clear 清除全部备份且只动备份文件', clearRun?.ok === true && clearRun.value?.deleted === 3 && clearRun.value?.groups === 2 && clearRun.value?.failed === 0 && clearRun.value?.freedBytes === expectedBackupBytes && testBackups.every(([name]) => !fs.existsSync(path.join(testBackupDir, name))) && fs.existsSync(path.join(testBackupDir, 'keep-me.txt')), clearRun);
		const clearAgain = await mover('mover.backups.clear', {});
		check('mover.backups.clear 空目录幂等返回 0', clearAgain?.ok === true && clearAgain.value?.deleted === 0 && clearAgain.value?.groups === 0 && clearAgain.value?.freedBytes === 0, clearAgain);

		const v3Tool = await v3Tools.get('mover_list_sessions').execute({}, {});
		check('mover_list_sessions 在 v3 注册表下返回工作区', Array.isArray(v3Tool?.workspaces) && v3Tool.workspaces.length === 2 && v3Tool.workspaces.some((item) => item.workspaceId === 'ws-v3-alpha' && item.path === v3WsA), v3Tool);
		check('mover_list_sessions 输出无显式 undefined（原 ToolCallError）', undefinedPaths(v3Tool).length === 0, undefinedPaths(v3Tool));

		const v3Dry = await tidy('tidy.workspaceRename', { workspaceId: 'ws-v3-alpha', newName: 'v3ws-alpha-renamed', dryRun: true });
		check('v3 工作区改名预检成功且不动目录/注册表', v3Dry?.ok === true && v3Dry.value?.dryRun === true && v3Dry.value.to === path.join(TMP, 'v3ws-alpha-renamed') && fs.existsSync(v3WsA) && v3EnvCalls.length === 0, v3Dry);
		const v3Rename = await tidy('tidy.workspaceRename', { workspaceId: 'ws-v3-alpha', newName: 'v3ws-alpha-renamed', confirm: true });
		const v3RenamedDir = path.join(TMP, 'v3ws-alpha-renamed');
		check('v3 工作区改名完成并回写注册表路径', v3Rename?.ok === true && v3Rename.value?.pathOk === true, v3Rename);
		check('v3 改名后旧目录消失、新目录与文件保留', !fs.existsSync(v3WsA) && fs.existsSync(path.join(v3RenamedDir, 'marker-a.txt')), fs.readdirSync(TMP));
		const v3EnvAfter = v3Envs.get('env-ws-v3-alpha');
		check('v3 改名走 environments.setResources（而非写 v2 record.path）', v3EnvCalls.length === 1 && v3EnvCalls[0].id === 'env-ws-v3-alpha' && v3EnvCalls[0].resources[0]?.kind === 'dir' && path.basename(v3EnvCalls[0].resources[0].path) === 'v3ws-alpha-renamed', v3EnvCalls);
		check('v3 environments 主目录指向新目录', fs.realpathSync(v3EnvAfter.resources[0].path) === fs.realpathSync(v3RenamedDir), v3EnvAfter.resources);
		const v3ListAfter = await tidy('tidy.workspaceList', {});
		check('v3 改名后工作区列表显示新路径', v3ListAfter?.ok === true && v3ListAfter.value.items.some((item) => item.workspaceId === 'ws-v3-alpha' && item.path === v3EnvAfter.resources[0].path), v3ListAfter?.value?.items);
		let v3UnsupportedError = '';
		try {
			await compatRegistryForTest(v3Registry).get('ws-v3-beta').mutate((record) => ({ ...record, path: v3WsB, sessionIds: [...record.sessionIds, 'session-unsupported'] }));
		} catch (err) { v3UnsupportedError = String(err?.message ?? err); }
		check('v3 兼容层拒绝静默丢弃 path/title 以外的 mutate 字段', v3UnsupportedError.includes('sessionIds') && !v3Entities[1].record.sessionIds.includes('session-unsupported') && v3EnvCalls.length === 1, v3UnsupportedError);
	} finally {
		for (const dispose of v3Disposers.reverse()) { try { dispose(); } catch { /* ignore */ } }
	}
	check('v3 挂载/改名期间无警告日志', v3Logs.length === 0, v3Logs);
	console.log('zstd 会话日志分帧与旧式单帧修复');
	{
		const oldPath = path.join(TMP, '旧工作区', '报告.md');
		const newPath = path.join(TMP, '归档区', '报告.md');
		const header = { type: 'session', version: 4, id: 'session-zstd-00000001', createdAt: 1000, cwd: path.join(TMP, '旧工作区'), isSeeded: false, delegationDepth: 0, agentPreset: 'default' };
		const events = [
			{ type: 'session/title', seq: 0, time: 1001, data: { title: '旧路径' } },
			{ type: 'tool/call', seq: 1, time: 1002, data: { turn: 1, step: 1, callId: 'call_1', name: 'write', arguments: JSON.stringify({ file_path: oldPath }) } },
			{ type: 'tool/result', seq: 2, time: 1003, data: { callId: 'call_1', content: oldPath, isError: false } }
		];
		const eventsText = events.map((event) => `${JSON.stringify(event)}\n`).join('');
		const checksummed = (bytes) => (bytes[4] & 0x04) !== 0;

		const canonicalBytes = Buffer.concat([
			zstdFrame(`${JSON.stringify({ ...header, cwd: '/old/project' })}\n`),
			zstdFrame(`${JSON.stringify(events[0])}\n`, false),
			zstdFrame(`${JSON.stringify(events[1])}\n`, false)
		]);
		const canonicalRewritten = rewriteHeaderCwd(canonicalBytes, '/new/project');
		const canonicalRanges = scanFrames(canonicalRewritten);
		const originalRanges = scanFrames(canonicalBytes);
		check('mover rewriteHeaderCwd 正常多帧帧数不变且首帧仅 header', canonicalRanges.length === 3 && zlib.zstdDecompressSync(canonicalRewritten.subarray(...canonicalRanges[0])).toString('utf8') === `${JSON.stringify({ ...header, cwd: '/new/project' })}\n`, canonicalRanges);
		check('mover rewriteHeaderCwd 正常多帧 header 更新且 events 字节级保留', readHeader(canonicalRewritten).cwd === '/new/project' && canonicalRewritten.subarray(canonicalRanges[0][1]).equals(canonicalBytes.subarray(originalRanges[0][1])));
		check('mover rewriteHeaderCwd 新 header 帧带 checksum', checksummed(canonicalRewritten.subarray(...canonicalRanges[0])));

		const legacyBytes = zstdFrame(`${JSON.stringify({ ...header, cwd: '/old/legacy' })}\n${eventsText}`, false);
		const legacyRewritten = rewriteHeaderCwd(legacyBytes, '/new/legacy');
		const legacyRanges = scanFrames(legacyRewritten);
		const legacyTexts = legacyRanges.map(([start, end]) => zlib.zstdDecompressSync(legacyRewritten.subarray(start, end)).toString('utf8'));
		check('mover rewriteHeaderCwd 旧式单帧拆成 header + events 两帧', legacyRanges.length === 2, legacyRanges.length);
		check('mover rewriteHeaderCwd 旧式单帧首帧仅一行新 header', legacyTexts[0] === `${JSON.stringify({ ...header, cwd: '/new/legacy' })}\n`, legacyTexts[0]);
		check('mover rewriteHeaderCwd 旧式单帧 events 完整保留', legacyTexts[1] === eventsText);
		check('mover rewriteHeaderCwd 旧式单帧可被严格 readHeader 读取且新帧带 checksum', readHeader(legacyRewritten).cwd === '/new/legacy' && legacyRanges.every(([start, end]) => checksummed(legacyRewritten.subarray(start, end))));

		const canonicalSid = 'session-zstd-a0000001';
		await writeCanonicalSessionLog(canonicalSid, { ...header, id: canonicalSid }, events);
		const canonicalTidy = await _internals.rewriteSessionPaths(canonicalSid, [{ from: oldPath, to: newPath }]);
		const canonicalAfter = readZstdFrameDetails(canonicalSid);
		const canonicalEventRecords = canonicalAfter.slice(1).map((frame) => frame.text.split('\n').filter(Boolean).map((line) => JSON.parse(line)));
		check('tidy 正常多帧改写保持帧数且首帧仍恰好一行 header', canonicalAfter.length === 4 && canonicalAfter[0].text === `${JSON.stringify({ ...header, id: canonicalSid })}\n` && canonicalAfter[0].text.indexOf('\n') === canonicalAfter[0].text.length - 1, canonicalAfter[0].text);
		check('tidy 正常多帧改写替换所有命中事件且不丢事件', canonicalTidy.changed === 2 && canonicalAfter[1].text === `${JSON.stringify(events[0])}\n` && canonicalAfter.slice(2).every((frame) => frame.text.includes(newPath)) && canonicalAfter.every((frame) => !frame.text.includes(oldPath)) && canonicalEventRecords.flat().length === events.length, canonicalTidy);
		check('tidy 正常多帧改写输出全部带 checksum', canonicalAfter.every((frame) => frame.checksum));
		check('tidy 正常多帧改写后事件 JSON 仍完整可解析', canonicalEventRecords.flat().every((event, index) => event.seq === events[index].seq));

		const legacySid = 'session-zstd-b0000002';
		await writeRawSessionLog(legacySid, [`${JSON.stringify({ ...header, id: legacySid })}\n${eventsText}`]);
		const legacyBefore = readZstdFrameDetails(legacySid);
		const legacyTidy = await _internals.rewriteSessionPaths(legacySid, [{ from: oldPath, to: newPath }]);
		const legacyAfter = readZstdFrameDetails(legacySid);
		const expectedEvents = eventsText.replaceAll(oldPath, newPath);
		check('tidy 旧式单帧改写拆成 header + events 两帧', legacyBefore.length === 1 && legacyAfter.length === 2 && legacyTidy.changed === 1 && !legacyTidy.skipped, legacyTidy);
		check('tidy 旧式单帧首帧仅一行原 header', legacyAfter[0].text === `${JSON.stringify({ ...header, id: legacySid })}\n`);
		check('tidy 旧式单帧 events 拆帧后逐字保留并完成路径替换', legacyAfter[1].text === expectedEvents && !legacyAfter[1].text.includes(oldPath), legacyAfter[1].text);
		check('tidy 旧式单帧改写输出所有帧带 checksum', legacyAfter.every((frame) => frame.checksum));
		const diskEvents = await _internals.readSessionEventsFromDisk(legacySid);
		check('磁盘兜底读法按帧结构读出 header 与全部事件', diskEvents.length === 4 && diskEvents[0].type === 'session' && diskEvents[3].seq === 2, diskEvents.length);

		const badSid = 'session-zstd-c0000003';
		await writeRawSessionLog(badSid, [`${JSON.stringify({ ...header, id: badSid })}\n{"type":"tool/call"`]);
		const badBefore = fs.readFileSync(sessionLogFile(badSid));
		const badTidy = await _internals.rewriteSessionPaths(badSid, [{ from: oldPath, to: newPath }]);
		check('tidy 旧式单帧事件残缺时拒绝改写且原文件不变', badTidy.changed === 0 && badTidy.skipped === 'invalid-legacy-events' && fs.readFileSync(sessionLogFile(badSid)).equals(badBefore), badTidy);
	}
	console.log('会话元数据修复（标题投影 / 归属）');
	{
		const oldHome = process.env.DSH_HOME;
		process.env.DSH_HOME = path.join(TMP, 'repair-home');
		try {
			const wsPath = path.join(TMP, 'repair-ws');
			const otherPath = path.join(TMP, 'repair-other');
			await fsp.mkdir(wsPath, { recursive: true });
			await fsp.mkdir(otherPath, { recursive: true });
			const mkHeader = (id, createdAt, extra = {}) => ({ type: 'session', version: 4, id, createdAt, cwd: wsPath, isSeeded: false, delegationDepth: 0, agentPreset: 'ptc', ...extra });
			const titleEvent = (seq, title) => ({ type: 'session/title', seq, time: 1000 + seq, data: { title, messageSeqs: [], source: { kind: 'user' } } });
			const existingId = 'session-repair-00000001';
			const mergeId = 'session-repair-00000002';
			const validId = 'session-repair-00000003';
			const unregId = 'session-repair-00000004';
			const noTitleId = 'session-repair-00000005';
			const subId = '11111111-1111-4111-8111-111111111111';
			const otherId = 'session-repair-00000006';
			const runningId = 'session-repair-00000007';
			const headers = {
				[existingId]: mkHeader(existingId, 1000),
				[mergeId]: mkHeader(mergeId, 2000),
				[validId]: mkHeader(validId, 3000),
				[unregId]: mkHeader(unregId, 4000),
				[noTitleId]: mkHeader(noTitleId, 5000),
				[subId]: mkHeader(subId, 6000, { parentSession: existingId, origin: 'subagent', delegationDepth: 1 }),
				[otherId]: mkHeader(otherId, 7000, { cwd: otherPath }),
				[runningId]: mkHeader(runningId, 7500)
			};
			await writeCanonicalSessionLog(existingId, headers[existingId], [titleEvent(1, '既缺缓存标题')]);
			await writeCanonicalSessionLog(mergeId, headers[mergeId], [titleEvent(2, '补齐空标题缓存')]);
			await writeCanonicalSessionLog(validId, headers[validId], [titleEvent(3, '日志里的旧名')]);
			await writeCanonicalSessionLog(unregId, headers[unregId], [titleEvent(4, '未挂载但缺标题')]);
			await writeCanonicalSessionLog(noTitleId, headers[noTitleId], [{ type: 'turn/start', seq: 1, time: 1, data: {} }]);
			await writeCanonicalSessionLog(subId, headers[subId], [titleEvent(5, '子会话标题')]);
			await writeCanonicalSessionLog(otherId, headers[otherId], [titleEvent(6, '无匹配工作区')]);
			await writeCanonicalSessionLog(runningId, headers[runningId], [{ type: 'turn/start', seq: 1, time: 1, data: {} }]);
			const logsBefore = new Map([existingId, mergeId, validId, unregId, noTitleId, subId, otherId, runningId].map((id) => [id, fs.readFileSync(sessionLogFile(id))]));
			const cacheMap = new Map([
				[mergeId, { identity: { formatVersion: 4, createdAt: 2000, cwd: wsPath, isSeeded: false, inheritedEventCount: 0 }, rows: { plan: { ver: 1, seq: 1, val: { kept: true } }, title: { ver: 1, seq: 0, val: null } } }],
				[validId, { identity: { formatVersion: 4, createdAt: 3000, cwd: wsPath, isSeeded: false, inheritedEventCount: 0 }, rows: { title: { ver: 1, seq: 3, val: '已有标题' } } }]
			]);
			const cachePuts = [];
			const cacheTable = { get: (id) => cacheMap.get(id), put: async (id, value) => { cachePuts.push(id); cacheMap.set(id, value); } };
			const entity = { id: 'ws-repair', title: '修复工作区', path: wsPath, record: { sessionIds: [existingId, mergeId, validId, noTitleId] }, attachSession: async (id) => { if (!entity.record.sessionIds.includes(id)) entity.record.sessionIds.unshift(id); } };
			const registry = { list: () => [entity], archivedSessionIds: [] };
			const ctx = {
				get(key) {
					if (key === 'workspaceRegistry') return registry;
					if (key === 'sessionPersistence') return { list: async () => Object.values(headers).map((header) => ({ header, revision: 1, sizeBytes: 1 })) };
					if (key === 'sessionProjectionCache') return { table: cacheTable };
					if (key === 'agents') return { get: (id) => (id === runningId ? { status: 'running' } : undefined) };
					return undefined;
				},
				logger: { info() {}, warn() {} }
			};
			const dry = await _internals.repairSessionMetadata(ctx, { dryRun: true });
			check('repair dryRun 报告 4 个缺标题（含无匹配工作区者）与 1 个未挂载会话且不写入', dry.dryRun === true && dry.summary.titlePlanned === 4 && dry.summary.titleRepaired === 0 && dry.summary.membershipPlanned === 1 && dry.summary.membershipAttached === 0 && cachePuts.length === 0 && !entity.record.sessionIds.includes(unregId), dry.summary);
			check('repair dryRun 不把运行中的未挂载会话算作待挂载', !dry.membership.planned.some((item) => item.sessionId === runningId) && dry.membership.skipped.some((item) => item.sessionId === runningId && item.reason === 'running'), dry.membership);
			const repairTool = _internals.createAgentTools(ctx).find((tool) => tool.name === 'workspace_session_tidy');
			check('repair 工具暴露 repair 模式与 dryRun 参数', repairTool.parameters.properties.mode.enum.includes('repair') && repairTool.parameters.properties.dryRun?.type === 'boolean' && repairTool.description.includes('mode=repair'));
			const toolDry = await repairTool.execute({ mode: 'repair' }, {});
			check('repair 工具默认只读预览且返回 dryRun=true', toolDry.dryRun === true && toolDry.summary.titlePlanned === 4 && cachePuts.length === 0 && !entity.record.sessionIds.includes(unregId), toolDry.summary);
			const applied = await _internals.repairSessionMetadata(ctx, { dryRun: false });
			const titlesBySession = new Map(applied.titles.repaired.map((item) => [item.sessionId, item.title]));
			check('repair apply 补齐 4 个标题并挂回未挂载会话', applied.summary.titleRepaired === 4 && applied.summary.titleFailed === 0 && applied.summary.membershipAttached === 1 && applied.summary.membershipFailed === 0 && entity.record.sessionIds.includes(unregId) && !entity.record.sessionIds.includes(runningId) && applied.membership.skipped.some((item) => item.sessionId === runningId && item.reason === 'running'), applied.summary);
			check('repair 标题来自日志最后一个 session/title 且身份与 seq 正确', titlesBySession.get(existingId) === '既缺缓存标题' && titlesBySession.get(mergeId) === '补齐空标题缓存' && titlesBySession.get(unregId) === '未挂载但缺标题' && cacheMap.get(existingId)?.identity?.formatVersion === 4 && cacheMap.get(existingId)?.identity?.createdAt === 1000 && cacheMap.get(existingId)?.rows?.title?.seq === 1 && cacheMap.get(existingId)?.rows?.title?.ver === 1, cacheMap.get(existingId));
			check('repair 合并已有缓存记录并保留其他投影行', cacheMap.get(mergeId)?.rows?.plan?.val?.kept === true && cacheMap.get(mergeId)?.rows?.title?.val === '补齐空标题缓存' && cacheMap.get(mergeId)?.identity?.createdAt === 2000, cacheMap.get(mergeId));
			check('repair 不覆盖已有非空标题缓存', cacheMap.get(validId)?.rows?.title?.val === '已有标题' && !cachePuts.includes(validId), cachePuts);
			check('repair 不收无标题日志与子会话，无匹配工作区者只补标题不挂载', !cacheMap.has(noTitleId) && !cacheMap.has(subId) && cacheMap.get(otherId)?.rows?.title?.val === '无匹配工作区' && !entity.record.sessionIds.includes(otherId) && applied.membership.planned.length === 1, applied.membership.skipped);
			check('repair 不改写会话日志且第二次执行幂等', [existingId, mergeId, validId, unregId, noTitleId, subId, otherId, runningId].every((id) => fs.readFileSync(sessionLogFile(id)).equals(logsBefore.get(id))) && (await _internals.repairSessionMetadata(ctx, { dryRun: false })).summary.titleRepaired === 0 && (await _internals.repairSessionMetadata(ctx, { dryRun: false })).summary.membershipAttached === 0);
		} finally {
			process.env.DSH_HOME = oldHome;
		}
	}
	console.log('摘要缓存');
	{
		const cacheWs = { id: 'ws-cache', path: path.join(TMP, 'cache-ws'), title: '缓存工作区' };
		await fsp.mkdir(cacheWs.path, { recursive: true });
		await write(path.join(cacheWs.path, 'docs', 'a.txt'), 'A');
		const cacheSid = 'session-cache0001-0000-0000-0000-000000000001';
		const cacheEvents = [
			{ type: 'session/title', seq: 1, data: { title: '缓存会话' } },
			{ type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: '请保存到 docs/a.txt' }] } },
			toolCall(3, 'write', { file_path: 'docs/a.txt' })
		];
		const cacheSessions = { [cacheSid]: { title: '缓存会话', revision: 7, events: cacheEvents } };
		const cctx1 = makeCtx(cacheWs, cacheSessions);
		const cacheFile = path.join(process.env.DSH_HOME, 'cache', 'session-tidy', 'summaries.json');
		const first = await _internals.runTidy(cctx1, { preview: false });
		const cacheJson1 = JSON.parse(await fsp.readFile(cacheFile, 'utf8'));
		const firstEntry = cacheJson1.summaries?.[cacheSid];
		check('首次整理生成摘要缓存并记录修订号与提及文本', first.ok === true && cacheJson1.version === 1 && firstEntry?.revision === '7' && firstEntry.base.mentionTexts.some((text) => text.includes('请保存到 docs/a.txt')) && (cctx1._readCounts.get(cacheSid) ?? 0) >= 1, { first: first.ok, firstEntry });
		await _internals.runTidy(cctx1, { preview: false });
		cctx1._readCounts.clear();
		const second = await _internals.runTidy(cctx1, { preview: true });
		const secondRow = second.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === cacheSid);
		check('会话修订号未变时复用缓存，不再打开日志', second.ok === true && (cctx1._readCounts.get(cacheSid) ?? 0) === 0 && secondRow?.files?.length === 0, { reads: [...cctx1._readCounts], secondRow });
		cacheSessions[cacheSid].revision = 8;
		cacheSessions[cacheSid].events.push(toolCall(4, 'write', { file_path: 'docs/b.txt' }));
		await write(path.join(cacheWs.path, 'docs', 'b.txt'), 'B');
		const cctx2 = makeCtx(cacheWs, cacheSessions);
		const third = await _internals.runTidy(cctx2, { preview: true });
		const cacheJson2 = JSON.parse(await fsp.readFile(cacheFile, 'utf8'));
		const thirdRow = third.value?.workspaces?.[0]?.rows?.find((row) => row.sessionId === cacheSid);
		check('会话修订号变化会重读日志、更新缓存并扫出新文件', third.ok === true && (cctx2._readCounts.get(cacheSid) ?? 0) >= 1 && cacheJson2.summaries?.[cacheSid]?.revision === '8' && thirdRow?.files?.includes('docs/b.txt'), { reads: [...cctx2._readCounts], revision: cacheJson2.summaries?.[cacheSid]?.revision, thirdRow });
		await fsp.writeFile(cacheFile, '{broken json', 'utf8');
		const cctx3 = makeCtx(cacheWs, cacheSessions);
		const fourth = await _internals.runTidy(cctx3, { preview: true });
		check('缓存文件损坏时退化为重读日志且整理不失败', fourth.ok === true && (cctx3._readCounts.get(cacheSid) ?? 0) >= 1, { reads: [...cctx3._readCounts] });
	}
	console.log('清单持久化');
	check('清单文件存在', fs.existsSync(_internals.manifestPath('ws-1')), _internals.manifestPath('ws-1'));

	await fsp.rm(TMP, { recursive: true, force: true });
	console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
	process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
