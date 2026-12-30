// dsh-session-tidy — host half
//
// 把「会话产生的临时/输出文件」整理进 `<工作区>/<会话名>-<8位会话ID>/`：
//   * 归属按会话日志里的写文件类工具调用（write/edit/present/office/univer…）精确判定，
//     归属不明的文件一律不动；
//   * 只处理工作区目录内的真实文件，跳过仍在进行中的会话、已归档过的文件、符号链接本身；
//   * 移动后原路径留下指向归档夹的相对符号链接，因此会话里记着的旧路径依旧可打开；
//   * 会话改名（session/title 事件）时自动把归档夹改名，并重建其中的相对链接；
//   * 文件夹名重复、目标已存在等情况都做了去重与自愈，重复点击是幂等的。
//
// 结构与已装插件 dsh-workspace-mover 保持一致：cordis 插件 + connection RPC + 可选 agent 工具。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { apply as applyWorkspaceMover, repointWorkspace, assertNoResidentWriter, listPersistenceHeaders, rawRecordSessionIds, scanFrames, workspacePathOf } from '../vendor/mover/index.js';

export const name = 'dsh-session-tidy';

const CHANNEL = '/session-tidy';

// 免审批根目录：这些目录下的工作区整理不需要用户审批（默认 ~/AI）。
// 工作区全部落在这些根目录内时才免审批；只要有一个在外面，仍然走审批。
const TRUSTED_ROOTS = [path.join(os.homedir(), 'AI')];

/** 插件自身的包目录：整理时永不搬动（否则会把自己的源码归档掉，profile 的 link 依赖就断了）。 */
const SELF_ROOT = (() => {
	try {
		const url = new URL(import.meta.url);
		return path.dirname(path.dirname(decodeURIComponent(url.pathname)));
	} catch {
		return '';
	}
})();

function insideRoot(target, root) {
	const t = path.resolve(String(target));
	const r = path.resolve(String(root));
	if (t === r) return true;
	return t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

/** 判断本次要整理的工作区是否全部位于免审批根目录内。 */
function tidyTrust(ctx, workspaceId) {
	const registry = peekService(ctx, 'workspaceRegistry');
	if (typeof registry?.list !== 'function') return { trusted: false, roots: TRUSTED_ROOTS, paths: [] };
	const paths = [];
	for (const entity of registry.list()) {
		if (!entity?.id) continue;
		const dir = workspacePathOf(registry, entity);
		if (typeof dir !== 'string') continue;
		if (typeof workspaceId === 'string' && workspaceId !== '' && entity.id !== workspaceId) continue;
		paths.push(dir);
	}
	if (paths.length === 0) return { trusted: false, roots: TRUSTED_ROOTS, paths };
	const trusted = paths.every((target) => TRUSTED_ROOTS.some((root) => insideRoot(target, root)));
	return { trusted, roots: TRUSTED_ROOTS, paths };
}
const PLUGIN_VERSION = '0.9.35';
const MANIFEST_VERSION = 1;
/** 会话摘要缓存的格式版本：summarizeEvents 的行为变化时 +1，让旧缓存全部失效。 */
const SUMMARY_VERSION = 1;
const SUMMARY_CACHE_VERSION = 1;
/** 归档夹命名：<任意名>-<8位十六进制>。 */
// 归档夹名以 8 位十六进制结尾；但项目目录也常以日期结尾（`项目评分表-20261125`），
// 8 位纯数字恰好都是合法的十六进制字符——用日期形态排除掉，否则会话产物会被当成
// 「已经在归档夹里」而永远不整理。
const ARCHIVE_RE = /^(.+?)[-_ ]((?!(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$)[0-9a-f]{8})$/;
/** 宽口径（大小写、非十六进制 id 都认），只在已知会话 id 时用来定位归档夹。 */
const ARCHIVE_NAME_RE = /^(.+?)[-_ ]([0-9a-z]{8})$/i;
/** 这些目录里的文件不碰（版本库/依赖缓存等）。 */
const IGNORED_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', '.DS_Store', '.Trash', '.tmp', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.ipynb_checkpoints']);
const JUNK_FILES = new Set(['.DS_Store', 'Thumbs.db', '.localized', 'desktop.ini']);
/** 工作区根部「用完即弃」的目录：Python / Chrome 的临时缓存，不是会话产出，整理时收进回收站。 */
const ROOT_JUNK_DIRS = new Set(['__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.ipynb_checkpoints', '.hypothesis']);
const ROOT_JUNK_DIR_RE = /^(_?chrome[ _-]?profile[0-9._-]*|\.pyc[0-9._-]*)$/i;
/** DSH-office 渲染用的临时目录（`.dsh-office.<随机串>`），内容可重新生成，不归档。 */
const JUNK_DIR_RE = /^\.dsh-office(?:\.|$)/;

function isJunkFile(rel) {
	const name = rel.split(path.sep).at(-1) ?? '';
	if (JUNK_FILES.has(name)) return true;
	return /\.pyc$|\.pyo$/.test(name);
}
function isJunkDir(name) {
	return JUNK_DIR_RE.test(name);
}
const MAX_FILES_PER_SESSION = 4000;
// 归属规则的版本：改了提取逻辑（例如支持 shell 产物）就加一，强制老清单重扫一次
const SCAN_VERSION = 19;
// 「已归档引用对账」的版本：旧版本归档时没记 links，日志里的旧路径因此没被改写；
// 每个会话补一次对账后记下这个版本，避免每次整理都重读整份日志
const REF_REPAIR_VERSION = 4;

/**
 * 写文件类工具 → 参数字段。只认明确产出文件的调用，读取类工具一概不算归属。
 * 表外的工具再按名字后缀（create/export/write/…）兜底挑选常见路径字段。
 */
const TOOL_PATH_FIELDS = {
	write: ['file_path'],
	edit: ['file_path'],
	present: ['files[].path'],
	word_create: ['path'],
	word_update: ['path'],
	excel_create: ['path'],
	excel_update: ['path'],
	ppt_create: ['path'],
	univer_new: ['file'],
	univer_import: ['file'],
	univer_export: ['output'],
	univer_print_pdf: ['output'],
	univer_screenshot: ['output'],
	univer_compile_svg: ['file'],
	univer_worktree: ['file'],
	univer_unit: ['file'],
	univer_execute: ['file'],
	dsh_ppt_propose: ['target'],
	dsh_ppt_preview: ['target']
};
const WRITE_TOOL_SUFFIX = /(create|export|write|edit|update|render|save|generate|print)$/;
const GENERIC_PATH_FIELDS = ['file_path', 'path', 'file', 'output', 'output_dir', 'out'];

//#region 基础工具
const ok = (value) => ({ ok: true, value });
const fail = (code, message, details) => ({ ok: false, error: { code, message, details: details ?? {} } });

function peekService(ctx, key) {
	try { return ctx?.get?.(key); } catch { return undefined; }
}

function loggerOf(ctx) {
	const logger = ctx?.logger;
	return {
		info: (m) => logger?.info?.(`session-tidy: ${m}`),
		warn: (m) => logger?.warn?.(`session-tidy: ${m}`)
	};
}

function homeDir() {
	const fromEnv = process.env.DSH_HOME;
	if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv;
	return path.join(os.homedir(), '.dsh');
}

function manifestDir() {
	return path.join(homeDir(), 'session-output');
}

function manifestPath(workspaceId) {
	const safe = String(workspaceId).replace(/[^A-Za-z0-9_.-]/g, '_');
	return path.join(manifestDir(), `${safe}.json`);
}

async function readJson(file) {
	try {
		return JSON.parse(await fsp.readFile(file, 'utf8'));
	} catch {
		return undefined;
	}
}

async function writeJsonAtomic(file, value) {
	await fsp.mkdir(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	await fsp.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
	await fsp.rename(tmp, file);
}

async function pathExists(p) {
	try { await fsp.lstat(p); return true; } catch { return false; }
}

async function isRealFile(p) {
	try {
		const st = await fsp.lstat(p);
		return st.isFile();
	} catch {
		return false;
	}
}

async function isDirectory(p) {
	try {
		const st = await fsp.lstat(p);
		return st.isDirectory();
	} catch {
		return false;
	}
}

/** 相对 root 的相对路径；不在 root 内返回 undefined。 */
function relativeInside(root, target) {
	const rel = path.relative(root, target);
	if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
	return rel;
}

function shortId(sessionId) {
	const raw = String(sessionId ?? '').replace(/^session-/, '');
	const m = /^[0-9a-f]{8}/i.exec(raw);
	if (m) return m[0].toLowerCase();
	return raw.replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toLowerCase() || 'unknown0';
}

/** 文件系统安全的名字：去掉路径分隔符与保留字符，压缩空白，限长。 */
function sanitizeName(input) {
	let text = String(input ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ');
	text = text.replace(/[/\\:*?"<>|]/g, '_');
	text = text.replace(/\s+/g, ' ').trim();
	text = text.replace(/^\.+/, '').replace(/[. ]+$/, '');
	if (text.length > 60) text = text.slice(0, 60).trim();
	return text || '未命名会话';
}

function folderNameFor(title, sessionId) {
	return `${sanitizeName(title)}-${shortId(sessionId)}`;
}
//#endregion

//#region 会话标题与文件归属（读会话日志）
/** 投影缓存里的标题（读取失败即忽略，日志才是主来源）。 */
async function projectionTitles() {
	const map = new Map();
	const base = path.join(homeDir(), 'storages');
	const table = await readJson(path.join(base, 'session_projcache.json'));
	const rows = table?.tables?.sessions;
	if (rows && typeof rows === 'object') {
		for (const [id, row] of Object.entries(rows)) {
			const title = row?.rows?.title?.val;
			if (typeof title === 'string' && title.trim() !== '') map.set(id, title.trim());
		}
	}
	if (map.size > 0) return map;
	try {
		const dir = path.join(base, 'session_projcache', 'sessions');
		for (const file of await fsp.readdir(dir)) {
			if (!file.endsWith('.json')) continue;
			const record = await readJson(path.join(dir, file));
			const title = record?.record?.rows?.title?.val;
			if (typeof title === 'string' && title.trim() !== '') map.set(file.slice(0, -5), title.trim());
		}
	} catch { /* 目录不存在：忽略 */ }
	return map;
}

/** 读整份会话事件（官方 read 句柄，格式无关，无需自己解 zstd）。 */
/** 会话日志文件（persistence 打不开归档会话时的兜底读法）。 */
async function locateSessionLog(sessionId) {
	let groups = [];
	try { groups = await fsp.readdir(sessionsRoot(), { withFileTypes: true }); } catch { return undefined; }
	for (const group of groups) {
		if (!group.isDirectory()) continue;
		const dir = path.join(sessionsRoot(), group.name, sessionId);
		let files = [];
		try { files = await fsp.readdir(dir); } catch { continue; }
		for (const name of files) {
			if (name.startsWith('session.') && (name.endsWith('.jsonl.zstd') || name.endsWith('.jsonl'))) {
				return path.join(dir, name);
			}
		}
	}
	return undefined;
}

/** 每个完整 zstd 帧都必须以完整 JSONL 记录结束（DSH 的 fail-closed 约定）。 */
function isCompleteJsonLines(buffer) {
	if (buffer.length === 0 || buffer[buffer.length - 1] !== 0x0a) return false;
	try {
		for (const line of buffer.toString('utf8').slice(0, -1).split('\n')) JSON.parse(line);
		return true;
	} catch { return false; }
}

function isJsonObjectLine(buffer) {
	if (buffer.length === 0 || buffer[buffer.length - 1] !== 0x0a) return false;
	try {
		const value = JSON.parse(buffer.toString('utf8').slice(0, -1));
		return value !== null && typeof value === 'object' && !Array.isArray(value);
	} catch { return false; }
}

async function decompressZstd(buffer) {
	const zlib = await import('node:zlib');
	if (typeof zlib.zstdDecompressSync === 'function') {
		// 按 zstd 帧头/块边界逐帧解压；不能用魔数在各帧载荷里盲搜。
		const frames = scanFrames(buffer);
		return Buffer.concat(frames.map(([start, end]) => zlib.zstdDecompressSync(buffer.subarray(start, end))));
	}
	const { execFile } = await import('node:child_process');
	const tmp = path.join(os.tmpdir(), `session-tidy-${process.pid}-${Date.now()}.jsonl`);
	await fsp.writeFile(tmp, buffer);
	try {
		await new Promise((resolve, reject) => {
			execFile('zstd', ['-dc', '-q', tmp], { maxBuffer: 512 * 1024 * 1024 }, (err) => (err ? reject(err) : resolve()));
		});
		return await fsp.readFile(tmp);
	} finally {
		await fsp.rm(tmp, { force: true });
	}
}

/** 直接读磁盘上的会话日志（归档会话在 persistence 里可能打不开）。 */
async function readSessionEventsFromDisk(sessionId) {
	const file = await locateSessionLog(sessionId);
	if (!file) throw new Error(`找不到会话日志：${sessionId}`);
	let text;
	if (file.endsWith('.zstd')) {
		text = (await decompressZstd(await fsp.readFile(file))).toString('utf8');
	} else {
		text = await fsp.readFile(file, 'utf8');
	}
	const events = [];
	for (const line of text.split('\n')) {
		const trimmed = line.trim();
		if (trimmed === '') continue;
		try { events.push(JSON.parse(trimmed)); } catch { /* 跳过坏行 */ }
	}
	return events;
}

/** 把「原路径 → 归档路径」的改写排队，整理结束后统一写回会话日志。 */
function queueRewrite(options, sessionId, from, to) {
	if (!sessionId || !from || !to || from === to) return;
	const map = options?.rewrites;
	if (!(map instanceof Map)) return;
	const list = map.get(sessionId) ?? [];
	list.push({ from, to });
	map.set(sessionId, list);
}

async function backupSessionLog(file, sessionId) {
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const dir = path.join(homeDir(), '.tidy-backup', stamp, sessionId);
	try {
		await fsp.mkdir(dir, { recursive: true });
		await fsp.copyFile(file, path.join(dir, path.basename(file)));
	} catch { /* 备份失败不阻塞改写 */ }
}

async function rewriteProjcacheRefs(sessionId, pairs) {
	const file = projcacheFile(sessionId);
	let text = '';
	try { text = await fsp.readFile(file, 'utf8'); } catch { return false; }
	let next = text;
	for (const pair of pairs) next = next.split(pair.from).join(pair.to);
	if (next === text) return false;
	try { await fsp.writeFile(file, next); return true; } catch { return false; }
}

/**
 * 会话底层的「链接」：把会话日志里记录的原路径改写成归档后的真实路径。
 * 这样工作区里不需要保留任何符号链接，而会话里点开文件仍然指向正确位置。
 */
async function rewriteSessionPaths(sessionId, pairs) {
	// 长路径先替换：先改文件路径，再改它的父目录前缀，避免前缀替换后文件路径匹配不上
	const list = (pairs ?? [])
		.filter((pair) => pair && typeof pair.from === 'string' && pair.from !== '' && pair.to && pair.from !== pair.to)
		.sort((a, b) => b.from.length - a.from.length);
	if (list.length === 0) return { changed: 0 };
	const file = await locateSessionLog(sessionId);
	if (!file) return { changed: 0, skipped: 'no-log' };
	if (!file.endsWith('.zstd')) {
		let text = '';
		try { text = await fsp.readFile(file, 'utf8'); } catch { return { changed: 0, skipped: 'read-failed' }; }
		let next = text;
		for (const pair of list) next = next.split(pair.from).join(pair.to);
		if (next === text) return { changed: 0 };
		await backupSessionLog(file, sessionId);
		await fsp.writeFile(file, next);
		await rewriteProjcacheRefs(sessionId, list);
		return { changed: 1 };
	}
	const zlib = await import('node:zlib');
	if (typeof zlib.zstdDecompressSync !== 'function' || typeof zlib.zstdCompressSync !== 'function') {
		return { changed: 0, skipped: 'no-zstd-api' };
	}
	const buffer = await fsp.readFile(file);
	let frames;
	try { frames = scanFrames(buffer); } catch { return { changed: 0, skipped: 'corrupt-log' }; }
	if (frames.length === 0) return { changed: 0, skipped: 'empty-log' };
	const plain = [];
	for (const [start, end] of frames) {
		try { plain.push(zlib.zstdDecompressSync(buffer.subarray(start, end))); } catch { return { changed: 0, skipped: 'corrupt-frame' }; }
	}
	// DSH 要求首帧恰好只有一行 header；旧式单帧会把后续 events 拆成独立帧保留下来。
	const firstEnd = plain[0].indexOf(0x0a);
	if (firstEnd <= 0) return { changed: 0, skipped: 'invalid-header' };
	const segments = [{ buffer: plain[0].subarray(0, firstEnd + 1), source: 0 }];
	if (firstEnd + 1 < plain[0].length) {
		const tail = plain[0].subarray(firstEnd + 1);
		if (!isCompleteJsonLines(tail)) return { changed: 0, skipped: 'invalid-legacy-events' };
		segments.push({ buffer: tail, source: 0 });
	}
	for (let index = 1; index < plain.length; index += 1) {
		if (!isCompleteJsonLines(plain[index])) return { changed: 0, skipped: 'incomplete-event-frame' };
		segments.push({ buffer: plain[index], source: index });
	}
	if (!isJsonObjectLine(segments[0].buffer)) return { changed: 0, skipped: 'invalid-header' };
	const frameOptions = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
	const out = [];
	const changedSources = new Set();
	for (let index = 0; index < segments.length; index += 1) {
		const original = segments[index].buffer.toString('utf8');
		let next = original;
		for (const pair of list) next = next.split(pair.from).join(pair.to);
		const nextBuffer = Buffer.from(next, 'utf8');
		if (index === 0 ? !isJsonObjectLine(nextBuffer) : !isCompleteJsonLines(nextBuffer)) {
			return { changed: 0, skipped: 'invalid-rewrite' };
		}
		if (next !== original) changedSources.add(segments[index].source);
		out.push(zlib.zstdCompressSync(nextBuffer, frameOptions));
	}
	const changed = changedSources.size;
	if (changed === 0) return { changed: 0 };
	await backupSessionLog(file, sessionId);
	const tmp = `${file}.tidy-tmp`;
	await fsp.writeFile(tmp, Buffer.concat(out));
	await fsp.rename(tmp, file);
	await rewriteProjcacheRefs(sessionId, list);
	return { changed };
}

/** 旧模式遗留的工作区符号链接：删掉链接，并把引用改写到归档位置。 */
async function fileExists(target) {
	try { const stat = await fsp.stat(target); return stat.isFile() || stat.isDirectory(); } catch { return false; }
}

async function convertLegacyLinks(workspace, manifest, options) {
	let converted = 0;
	for (const [sessionId, entry] of Object.entries(manifest.sessions ?? {})) {
		const folder = typeof entry.folder === 'string' ? entry.folder : (await discoverArchiveDir(workspace.path, sessionId, entry?.folder)) ?? '';
		const links = Array.isArray(entry?.links) ? [...entry.links] : [];
		if (folder) {
			// 清单里没记到的链接（例如工作区被复制过）也一并清掉
			const known = new Set(links.map((link) => link?.link));
			for (const found of await findLinksInto(workspace.path, path.join(workspace.path, folder))) {
				if (!known.has(found.link)) links.push({ link: found.link, rel: found.rel, root: workspace.path });
			}
		}
		if (links.length === 0) {
			if (entry && Array.isArray(entry.links) === false) continue;
			if (!entry) continue;
		}
		const next = [];
		for (const link of links) {
			if (link?.converted === true) { next.push(link); continue; }
			if (typeof link?.link !== 'string' || link.link === '') continue;
			const root = typeof link?.root === 'string' && link.root !== '' ? link.root : workspace.path;
			const linkAbs = path.join(root, link.link);
			// 插件自身源码永不动（即使历史上被整理进来过）
			if (SELF_ROOT !== '' && (linkAbs === SELF_ROOT || linkAbs.startsWith(SELF_ROOT + path.sep))) continue;
			let stat = null;
			try { stat = await fsp.lstat(linkAbs); } catch { stat = null; }
			if (!stat) {
				// 原路径已经不存在（之前就归档好了），按「已归档」记账即可
				next.push({ ...link, converted: true, archivedAt: path.join(workspace.path, folder, typeof link?.rel === 'string' && link.rel !== '' ? link.rel : link.link) });
				continue;
			}
			if (!stat.isSymbolicLink()) { next.push(link); continue; }
			let target = path.join(workspace.path, folder, typeof link?.rel === 'string' && link.rel !== '' ? link.rel : link.link);
			try { target = await fsp.realpath(linkAbs); } catch { target = ''; }
			if (target === '' || !(await fileExists(target))) {
				// 悬空链接（归档夹已经不在了）：删掉链接但**不改写**日志，免得把路径指到不存在的位置
				try { await fsp.unlink(linkAbs); } catch { /* 忽略 */ }
				continue;
			}
			try { await fsp.unlink(linkAbs); } catch { continue; }
			queueRewrite(options, sessionId, linkAbs, target);
			next.push({ ...link, converted: true, archivedAt: target });
			converted += 1;
		}
		entry.links = next;
	}
	return converted;
}

/** 从事件值里收集以工作区绝对路径开头的字符串（文本里粘着标点的按分隔符截断）。 */
function collectWorkspacePathStrings(value, workspacePath, out, depth = 0) {
	if (depth > 16) return;
	if (typeof value === 'string') {
		const prefix = workspacePath + path.sep;
		// 路径可能出现在整段文字/命令的中间，不能只认 startsWith；逐个查找并截到分隔符。
		let from = 0;
		let found = false;
		for (;;) {
			const index = value.indexOf(prefix, from);
			if (index < 0) break;
			found = true;
			// 只在工作区前缀之后再找分隔符：前缀本身可能含空格（`00 工作文件`），
			// 从字符串开头扫描会把前缀截断，导致该工作区的路径全部漏收。
			const rest = value.slice(index + prefix.length);
			let end = rest.length;
			for (let i = 0; i < rest.length; i += 1) {
				const ch = rest[i];
				if (ch === '\n' || ch === '\r' || ch === '`' || ch === '<' || ch === '>' || ch === '"' || ch === '\'' || ch === ' ' || ch === '\t') { end = i; break; }
			}
			const candidate = (prefix + rest.slice(0, end)).trimEnd();
			if (candidate.length > prefix.length) out.add(candidate);
			from = index + prefix.length;
		}
		if (!found) {
			const trimmed = value.trim();
			if (trimmed.length < 200000 && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
				try { collectWorkspacePathStrings(JSON.parse(trimmed), workspacePath, out, depth + 1); } catch { /* 不是 JSON，忽略 */ }
			}
		}
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectWorkspacePathStrings(item, workspacePath, out, depth + 1);
		return;
	}
	if (value && typeof value === 'object') {
		for (const item of Object.values(value)) collectWorkspacePathStrings(item, workspacePath, out, depth + 1);
	}
}

/** 收集事件里的所有字符串（用于扫描消息里的相对路径链接）。 */
function collectAllEventStrings(value, out, depth = 0) {
	if (depth > 16 || out.total > 4 * 1024 * 1024) return;
	if (typeof value === 'string') {
		out.total += value.length;
		out.strings.push(value);
		return;
	}
	if (Array.isArray(value)) {
		// 同上：最近的字符串优先，避免长会话把末尾的相对链接/路径挤出上限。
		for (let i = value.length - 1; i >= 0; i -= 1) collectAllEventStrings(value[i], out, depth + 1);
		return;
	}
	if (value && typeof value === 'object') {
		for (const item of Object.values(value)) collectAllEventStrings(item, out, depth + 1);
	}
}

/** 嵌套遗留夹段（如 `标题__87a986a4`）：末 8 位必须与本会话短 id 一致，避免把普通目录误判成遗留夹。 */
function legacyNestedSplit(segment, sessionId) {
	const m = /^([^/]+[-_ ]([0-9a-f]{8}))$/.exec(segment);
	if (!m) return null;
	if (m[2] !== shortId(sessionId)) return null;
	return m[1];
}

/**
 * 已归档引用对账：旧版本整理时文件搬走了、清单却没记 links，
 * 会话日志里的旧绝对路径因此一直没被改写，会话里点开文件就是死链。
 * 这里从日志里反查「旧位置已不存在、归档夹里却有同名文件/目录」的路径，补出改写对。
 * 每个会话只做一次（refRepairVersion），会话进行中则先记进 pendingRewrites。
 */
async function repairArchivedReferences(ctx, workspacePath, sessionId, folder, entry, options, events, otherRoots = []) {
	if (!folder || !entry) return { repaired: 0 };
	if (entry.refRepairVersion === REF_REPAIR_VERSION) return { repaired: 0 };
	const folderAbs = path.join(workspacePath, folder);
	if (!(await isDirectory(folderAbs))) return { repaired: 0 };
	let list = events;
	if (!Array.isArray(list)) {
		try {
			list = await readSessionEvents(ctx, sessionId);
		} catch (err) {
			return { repaired: 0, error: `读取会话日志失败：${String(err?.message ?? err)}` };
		}
	}
	const protectedRoots = await ensureProtectedRoots();
	// 会话可能被 workspace mover 移到了别的工作区，日志里仍留着旧工作区的绝对路径。
	// 这些路径不属于当前工作区，但归档夹里通常有同相对路径的对应文件，需要一并改指。
	const roots = [workspacePath, ...otherRoots]
		.filter((value, index, all) => typeof value === 'string' && value && all.indexOf(value) === index)
		.sort((a, b) => b.length - a.length);
	const perRoot = new Map();
	for (const root of roots) {
		const collected = new Set();
		for (const event of list) collectWorkspacePathStrings(event, root, collected);
		if (collected.size > 0) perRoot.set(root, collected);
	}
	const seen = new Set();
	const pairs = [];
	for (const [root, strings] of perRoot) {
		const crossRoot = root !== workspacePath;
		for (const raw of strings) {
			const abs = path.resolve(raw);
			const rel = relativeInside(root, abs);
			if (!rel || seen.has(abs)) continue;
			if (insideProtected(abs, protectedRoots)) continue;
			if (await fileExists(abs)) continue;
			if (crossRoot) {
				// 旧工作区的路径：先去掉可能重复的归档夹名/遗留夹名，再按同相对路径找归档位置。
				let relTarget = rel;
				const firstSegment = relTarget.split(path.sep)[0];
				if (firstSegment === folder || (firstSegment && legacyNestedSplit(firstSegment, sessionId))) {
					relTarget = relTarget.slice(firstSegment.length + 1);
				}
				if (!relTarget) continue;
				const destAbs = path.join(folderAbs, relTarget);
				if (await fileExists(destAbs)) {
					seen.add(abs);
					pairs.push({ rel: null, from: abs, to: destAbs, external: true });
				}
				continue;
			}
			if (seen.has(rel)) continue;
		// 嵌套遗留夹：早期版本把「同名遗留归档夹」整目录搬进了归档夹，日志里留下
		// <归档夹>/<遗留夹名>/… 形式的死链。遗留夹被清理后，若归档夹里已有
		// 去掉遗留段的同名文件/目录，则把死链改指过去。
		const relFromFolder = abs.startsWith(folderAbs + path.sep) ? abs.slice(folderAbs.length + 1) : '';
		if (relFromFolder) {
			const slash = relFromFolder.indexOf(path.sep);
			if (slash > 0 && legacyNestedSplit(relFromFolder.slice(0, slash), sessionId) && relFromFolder.slice(0, slash) !== folder) {
				const stripped = path.join(folderAbs, relFromFolder.slice(slash + 1));
				if (await fileExists(stripped)) {
					seen.add(rel);
					pairs.push({ rel: null, from: abs, to: stripped });
					continue;
				}
			}
		}
		if (rel === folder || rel.startsWith(folder + path.sep)) continue;
		// 根目录遗留夹：<ws>/<遗留夹名>/… → 归档夹里的同名平铺位置
		const rootFirst = rel.split(path.sep)[0];
		if (rootFirst && rootFirst !== folder && legacyNestedSplit(rootFirst, sessionId)) {
			const stripped = path.join(folderAbs, rel.slice(rootFirst.length + 1));
			if (await fileExists(stripped)) {
				seen.add(rel);
				pairs.push({ rel: null, from: abs, to: stripped });
				continue;
			}
		}
		const destAbs = path.join(folderAbs, rel);
		if (await fileExists(destAbs)) {
			seen.add(rel);
			pairs.push({ rel, from: abs, to: destAbs });
			continue;
		}
	}
	}
	const relativePairs = [];
	const relativeSeen = new Set();
	const collected = { strings: [], total: 0 };
	for (const event of list) collectAllEventStrings(event, collected);
	const linkPattern = /<([^<>\n]{1,200})>|\]\(([^()\s]{1,200})\)/g;
	for (const text of collected.strings) {
		linkPattern.lastIndex = 0;
		for (const match of text.matchAll(linkPattern)) {
			const rel = (match[1] ?? match[2] ?? '').trim();
			if (!rel || relativeSeen.has(rel)) continue;
			if (rel.startsWith('/') || rel.startsWith('..') || rel.includes('://')) continue;
			const segments = rel.split('/');
			if (segments.some((segment) => !segment || segment === '.' || segment === '..')) continue;
			// 目录链接（如 `<素材包>`）没有扩展名，只要归档夹里确实有这个目录也要改写，
			// 否则会话里的目录卡片会一直指向已经搬走的位置。
			const sourceAbs = path.join(workspacePath, rel);
			if (await pathExists(sourceAbs)) continue;
			const destAbs = path.join(folderAbs, rel);
			if (!(await pathExists(destAbs))) continue;
			relativeSeen.add(rel);
			relativePairs.push({ from: `<${rel}>`, to: `<${destAbs}>` });
			relativePairs.push({ from: `](${rel})`, to: `](${destAbs})` });
		}
	}
	const links = Array.isArray(entry.links) ? entry.links.slice() : [];
	const known = new Set(links.map((link) => link?.link));
	const pending = Array.isArray(entry.pendingRewrites) ? entry.pendingRewrites.slice() : [];
	const rels = [];
	const extraPairs = relativePairs.slice();
	for (const linkItem of links) {
		const linkRel = typeof linkItem?.link === 'string' ? linkItem.link : '';
		if (!linkRel || seen.has(linkRel)) continue;
		const abs = path.join(workspacePath, linkRel);
		if (await fileExists(abs)) continue;
		// 修正清单里的嵌套遗留 rel：<遗留夹名>/… → <归档夹>/…（目标存在才改）
		const slash = linkRel.indexOf(path.sep);
		if (slash > 0 && legacyNestedSplit(linkRel.slice(0, slash), sessionId) && linkRel.slice(0, slash) !== folder) {
			const destAbs = path.join(folderAbs, linkRel.slice(slash + 1));
			if (await fileExists(destAbs)) {
				linkItem.link = folder + path.sep + linkRel.slice(slash + 1);
				linkItem.rel = linkItem.link;
				linkItem.archivedAt = destAbs;
				linkItem.repairedAt = Date.now();
				continue;
			}
		}
		const destAbs = path.join(folderAbs, linkRel);
		if (!(await fileExists(destAbs))) continue;
		// 失效的相对 UI 链接（<rel> 与 ](rel)）：host 只认绝对路径，改成归档绝对路径
		seen.add(linkRel);
		extraPairs.push({ from: `<${linkRel}>`, to: `<${destAbs}>` });
		extraPairs.push({ from: `](${linkRel})`, to: `](${destAbs})` });
		rels.push(linkRel);
	}
	if (pairs.length === 0 && extraPairs.length === 0) {
		if (!options?.preview) entry.refRepairVersion = REF_REPAIR_VERSION;
		return { repaired: 0 };
	}
	if (options?.preview) return { repaired: pairs.length + extraPairs.length };
	for (const pair of pairs) {
		if (options?.running === true) pending.push({ from: pair.from, to: pair.to });
		else queueRewrite(options, sessionId, pair.from, pair.to);
		if (pair.rel) {
			rels.push(pair.rel);
			if (!known.has(pair.rel)) {
				links.push({
					link: pair.rel,
					rel: pair.rel,
					root: workspacePath,
					converted: true,
					archivedAt: pair.to,
					repairedAt: Date.now()
				});
				known.add(pair.rel);
			}
		}
	}
	for (const pair of extraPairs) {
		if (options?.running === true) pending.push({ from: pair.from, to: pair.to });
		else queueRewrite(options, sessionId, pair.from, pair.to);
	}
	if (options?.running === true) {
		const done = Array.isArray(entry.dirRewrites) ? entry.dirRewrites.slice() : [];
		for (const rel of rels) {
			let dir = path.dirname(rel);
			while (dir && dir !== '.' && dir !== path.sep && !dir.startsWith('..')) {
				const abs = path.join(workspacePath, dir);
				if (await fileExists(abs)) break;
				const destAbs = path.join(folderAbs, dir);
				if (await fileExists(destAbs) && !done.includes(abs)) {
					pending.push({ from: abs, to: destAbs });
					done.push(abs);
				}
				dir = path.dirname(dir);
			}
		}
		entry.dirRewrites = done;
		entry.pendingRewrites = pending;
	} else {
		await queueDirRewrites(options, sessionId, workspacePath, folderAbs, rels, entry);
	}
	entry.links = links;
	entry.refRepairVersion = REF_REPAIR_VERSION;
	return { repaired: pairs.length + extraPairs.length };
}

async function readSessionEvents(ctx, sessionId, options = {}) {
	const attempts = Math.max(1, Number(options.attempts) || 4);
	let lastError;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		const persistence = peekService(ctx, 'sessionPersistence');
		if (typeof persistence?.open === 'function') {
			try {
				const handle = await persistence.open(sessionId, 'read');
				try {
					const result = await handle.read();
					return Array.isArray(result?.events) ? result.events : [];
				} finally {
					try { await handle.close(); } catch { /* 忽略关闭失败 */ }
				}
			} catch (err) {
				lastError = err;
			}
		} else {
			lastError = new Error('sessionPersistence.open 不可用');
		}
		if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
	}
	try {
		return await readSessionEventsFromDisk(sessionId);
	} catch (fallbackError) {
		const first = lastError?.message ?? lastError;
		const second = fallbackError?.message ?? fallbackError;
		throw new Error(`${first}；兜底读磁盘也失败：${second}`);
	}
}

function pickPathValues(toolName, args) {
	const fields = TOOL_PATH_FIELDS[toolName];
	const picked = [];
	if (Array.isArray(fields)) {
		for (const field of fields) {
			if (field === 'files[].path') {
				const files = args?.files;
				if (Array.isArray(files)) {
					for (const item of files) {
						if (typeof item === 'string') picked.push(item);
						else if (typeof item?.path === 'string') picked.push(item.path);
					}
				}
				continue;
			}
			const value = args?.[field];
			if (typeof value === 'string' && value.trim() !== '') picked.push(value);
		}
		return picked;
	}
	if (WRITE_TOOL_SUFFIX.test(toolName)) {
		for (const field of GENERIC_PATH_FIELDS) {
			const value = args?.[field];
			if (typeof value === 'string' && value.trim() !== '') { picked.push(value); break; }
		}
	}
	return picked;
}

/** 系统提示里「Current working directory: "..."」——会话被 workspace mover 搬走后，日志里的当前 cwd 以这条提醒为准。 */
const CWD_REMINDER_RE = /Current working directory:\s*"([^"\n]+)"/;

/** 从事件流里取：最后一个标题 + 该会话写过的文件（原始字符串，未解析）+ 每次工具调用发生的时间与 cwd。 */
/** 递归扫描事件里的所有字符串，统计每个关注目录被完整路径提到的次数（用于「用户明确让它处理这个目录」的归属）。 */
function scanWatchMentions(value, watches, counts, depth = 0) {
	if (depth > 12) return;
	if (typeof value === 'string') {
		if (value.length < 4 || watches.length === 0) return;
		for (let i = 0; i < watches.length; i += 1) {
			const watch = watches[i];
			let idx = value.indexOf(watch);
			while (idx >= 0) {
				const after = value.charAt(idx + watch.length);
				if (after === '' || /[\s"'`<>|;:)=,\]}\/\\]/.test(after)) { counts[i] += 1; break; }
				idx = value.indexOf(watch, idx + 1);
			}
		}
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) scanWatchMentions(item, watches, counts, depth + 1);
		return;
	}
	if (value && typeof value === 'object') {
		for (const key of Object.keys(value)) scanWatchMentions(value[key], watches, counts, depth + 1);
	}
}

function collectMentionText(mentionTexts, value) {
	if (typeof value === 'string' && value.length >= 4) mentionTexts.push(value);
}

/** 只依赖事件内容与 baseCwd 的摘要（不含与 watchDirs 有关的 mentions）：可安全缓存。 */
function analyzeEvents(events, workspacePath) {
	let title;
	let firstTime = 0;
	let lastTime = 0;
	let currentCwd = '';
	const rawPaths = [];
	const activity = [];
	const mentionTexts = [];
	for (const event of events) {
		if (event?.type === 'session') {
			if (currentCwd === '' && typeof event.cwd === 'string' && event.cwd !== '') currentCwd = event.cwd;
			continue;
		}
		if (typeof event?.time === 'number' && event.time > 0) {
			if (firstTime === 0 || event.time < firstTime) firstTime = event.time;
			if (event.time > lastTime) lastTime = event.time;
		}
		if (event?.type === 'session/title') {
			const next = event?.data?.title;
			if (typeof next === 'string' && next.trim() !== '') title = next.trim();
			continue;
		}
		if (event?.type === 'user/message') {
			const parts = event?.data?.content;
			if (Array.isArray(parts)) {
				for (const part of parts) {
					if (part?.type === 'text' && typeof part.text === 'string') {
						collectMentionText(mentionTexts, part.text);
						const hit = CWD_REMINDER_RE.exec(part.text);
						if (hit) currentCwd = hit[1];
					}
				}
			}
			continue;
		}
		let toolName;
		let args;
		let baseDir;
		if (event?.type === 'tool/call') {
			toolName = event?.data?.name;
			if (typeof toolName !== 'string') continue;
			try { args = JSON.parse(event?.data?.arguments ?? '{}'); } catch { continue; }
			if (!args || typeof args !== 'object') continue;
			baseDir = typeof args.cwd === 'string' && path.isAbsolute(args.cwd) ? args.cwd : (currentCwd || workspacePath);
		} else if (event?.type === 'tool/ptc-dispatch') {
			// run_code 里的嵌套工具调用（tools.bash / tools.write / …）：参数是对象，cwd 在 meta.cwd。
			toolName = event?.data?.name;
			if (typeof toolName !== 'string') continue;
			args = event?.data?.arguments;
			if (typeof args === 'string') {
				try { args = JSON.parse(args); } catch { continue; }
			}
			if (!args || typeof args !== 'object') args = {};
			const metaCwd = event?.data?.meta?.cwd ?? event?.data?.cwd;
			baseDir = typeof metaCwd === 'string' && path.isAbsolute(metaCwd) ? metaCwd : (currentCwd || workspacePath);
		} else {
			continue;
		}
		if (typeof event.time === 'number' && event.time > 0) activity.push({ t: event.time, cwd: baseDir });
		// 「明确指向这个目录」只认用户说的话与脚本/命令正文（run_code 的 code、shell 的 command）；
		// 读工具的 file_path 不算——读一下旧文件不代表这个目录是本次会话的产出。
		if (typeof args.code === 'string' && args.code !== '') collectMentionText(mentionTexts, args.code);
		const values = pickPathValues(toolName, args);
		for (const value of values) {
			if (typeof value !== 'string' || value.trim() === '') continue;
			rawPaths.push({ value, baseDir, dir: false });
			if (rawPaths.length > MAX_FILES_PER_SESSION * 4) break;
		}
		if (SHELL_TOOL_NAMES.has(toolName)) {
			let command = '';
			for (const field of SHELL_COMMAND_FIELDS) {
				if (typeof args[field] === 'string' && args[field].trim() !== '') { command = args[field]; break; }
			}
			if (command !== '') collectMentionText(mentionTexts, command);
			for (const item of shellOutputPaths(command, baseDir)) {
				rawPaths.push({
					value: item.value,
					baseDir: item.baseDir ?? baseDir,
					dir: item.dir,
					...(item.transferFrom ? { transferFrom: item.transferFrom } : {})
				});
				if (rawPaths.length > MAX_FILES_PER_SESSION * 4) break;
			}
		}
		if (rawPaths.length > MAX_FILES_PER_SESSION * 4) break;
	}
	return { title, rawPaths, firstTime, lastTime, activity, mentionTexts };
}

/** 用缓存的基础摘要 + 当前需要关注的目录，算出每个目录被明确提到的次数。 */
function summarizeAnalyzed(analyzed, watchDirs = []) {
	const watches = Array.isArray(watchDirs) ? watchDirs.filter((item) => typeof item === 'string' && item.length > 1) : [];
	const mentions = new Map();
	if (watches.length > 0) {
		const mentionCounts = new Array(watches.length).fill(0);
		for (const text of analyzed.mentionTexts ?? []) scanWatchMentions(text, watches, mentionCounts);
		for (let i = 0; i < watches.length; i += 1) if (mentionCounts[i] > 0) mentions.set(watches[i], mentionCounts[i]);
	}
	return { title: analyzed.title, rawPaths: analyzed.rawPaths, firstTime: analyzed.firstTime, lastTime: analyzed.lastTime, activity: analyzed.activity, mentions };
}

function summarizeEvents(events, workspacePath, watchDirs = []) {
	return summarizeAnalyzed(analyzeEvents(events, workspacePath), watchDirs);
}
//#endregion

//#region 清单（每个工作区一份，存 DSH_HOME/session-output）
function emptyManifest(workspace) {
	return {
		version: MANIFEST_VERSION,
		workspace: { id: workspace.id, path: workspace.path, title: workspace.title },
		updatedAt: 0,
		lastRun: null,
		sessions: {}
	};
}

async function loadManifest(workspace) {
	const raw = await readJson(manifestPath(workspace.id));
	if (raw && raw.version === MANIFEST_VERSION && raw.sessions && typeof raw.sessions === 'object') {
		raw.workspace = { id: workspace.id, path: workspace.path, title: workspace.title };
		return raw;
	}
	return emptyManifest(workspace);
}

async function saveManifest(workspace, manifest) {
	manifest.updatedAt = Date.now();
	await writeJsonAtomic(manifestPath(workspace.id), manifest);
}

/** 一次读入全部工作区的清单：跨工作区迁移必须看到「别的」工作区里的条目。 */
async function loadAllManifests() {
	const manifests = new Map();
	let files = [];
	try { files = await fsp.readdir(manifestDir()); } catch { return manifests; }
	for (const file of files) {
		if (!file.endsWith('.json')) continue;
		const raw = await readJson(path.join(manifestDir(), file));
		if (!raw || raw.version !== MANIFEST_VERSION || !raw.sessions || typeof raw.sessions !== 'object') continue;
		const workspaceId = typeof raw.workspace?.id === 'string' ? raw.workspace.id : file.slice(0, -5);
		manifests.set(workspaceId, raw);
	}
	return manifests;
}

/** 会话摘要缓存：`<DSH_HOME>/cache/session-tidy/summaries.json`。
 *  key = 会话 id；条目只存与 watchDirs 无关的基础摘要（事件内容 + baseCwd），
 *  用 snapshot.revision 判断事件有没有变，变了才重新读日志。 */
function summaryCachePath() {
	return path.join(homeDir(), 'cache', 'session-tidy', 'summaries.json');
}

// 同一个宿主进程里反复整理时，缓存文件不重复解析（59MB 的 JSON 一次要 ~0.3s）；
// 用文件 mtime+size 当指纹，文件被外部替换/损坏时仍会重新读取。
let summaryCacheMemory = null;

async function loadSummaryCache() {
	const file = summaryCachePath();
	let stamp = '';
	try {
		const stat = await fsp.stat(file);
		stamp = `${stat.mtimeMs}:${stat.size}`;
	} catch { /* 首次运行还没有缓存文件 */ }
	if (summaryCacheMemory && summaryCacheMemory.file === file && summaryCacheMemory.stamp === stamp) return summaryCacheMemory.cache;
	const cache = { entries: new Map(), dirty: false };
	const raw = stamp ? await readJson(file) : null;
	if (raw && raw.version === SUMMARY_CACHE_VERSION && raw.summaries && typeof raw.summaries === 'object') {
		for (const [sessionId, item] of Object.entries(raw.summaries)) {
			if (!item || item.v !== SUMMARY_VERSION || typeof item.revision !== 'string' || item.revision === '') continue;
			const base = item.base;
			if (!base || typeof base !== 'object' || !Array.isArray(base.rawPaths) || !Array.isArray(base.activity) || !Array.isArray(base.mentionTexts)) continue;
			cache.entries.set(sessionId, {
				revision: item.revision,
				baseCwd: typeof item.baseCwd === 'string' ? item.baseCwd : '',
				base: {
					title: typeof base.title === 'string' ? base.title : undefined,
					rawPaths: base.rawPaths,
					firstTime: Number(base.firstTime) || 0,
					lastTime: Number(base.lastTime) || 0,
					activity: base.activity,
					mentionTexts: base.mentionTexts
				}
			});
		}
	}
	summaryCacheMemory = { file, stamp, cache };
	return cache;
}

async function saveSummaryCache(cache) {
	if (!cache?.dirty) return;
	const summaries = {};
	for (const [sessionId, entry] of cache.entries) {
		summaries[sessionId] = { v: SUMMARY_VERSION, revision: entry.revision, baseCwd: entry.baseCwd, base: entry.base };
	}
	try {
		await fsp.mkdir(path.dirname(summaryCachePath()), { recursive: true });
		const tmp = `${summaryCachePath()}.${process.pid}.${Date.now()}.tmp`;
		await fsp.writeFile(tmp, JSON.stringify({ version: SUMMARY_CACHE_VERSION, summaries }), 'utf8');
		await fsp.rename(tmp, summaryCachePath());
		cache.dirty = false;
		const stat = await fsp.stat(summaryCachePath());
		summaryCacheMemory = { file: summaryCachePath(), stamp: `${stat.mtimeMs}:${stat.size}`, cache };
	} catch { /* 缓存写失败不影响整理本身的正确性 */ }
}

function cachedBaseSummary(cache, sessionId, revision, baseCwd) {
	if (!cache || typeof revision !== 'string' || revision === '') return undefined;
	const entry = cache.entries.get(sessionId);
	if (!entry || entry.revision !== revision || entry.baseCwd !== baseCwd) return undefined;
	return entry.base;
}

function rememberBaseSummary(cache, sessionId, revision, baseCwd, base) {
	if (!cache || typeof revision !== 'string' || revision === '') return;
	cache.entries.set(sessionId, { revision, baseCwd, base });
	cache.dirty = true;
}

function ensureManifest(manifests, workspace) {
	const existing = manifests.get(workspace.id);
	if (existing) {
		existing.workspace = { id: workspace.id, path: workspace.path, title: workspace.title };
		if (!existing.sessions || typeof existing.sessions !== 'object') existing.sessions = {};
		return existing;
	}
	const created = emptyManifest(workspace);
	manifests.set(workspace.id, created);
	return created;
}
//#endregion

//#region 归档夹与符号链接
async function listArchiveDirs(workspacePath) {
	const found = [];
	let entries;
	try { entries = await fsp.readdir(workspacePath, { withFileTypes: true }); } catch { return found; }
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const m = ARCHIVE_RE.exec(entry.name);
		if (m) found.push(entry.name);
	}
	return found;
}

/** 该会话在工作区里所有可能的归档夹（分隔符可能是 - _ 空格，旧版本 / 手工改过都算）。 */
async function discoverArchiveDirs(workspacePath, sessionId) {
	const short = shortId(sessionId);
	const candidates = [];
	let entries = [];
	try { entries = await fsp.readdir(workspacePath, { withFileTypes: true }); } catch { entries = []; }
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const m = ARCHIVE_NAME_RE.exec(entry.name);
		if (m && m[2].toLowerCase() === short) candidates.push(entry.name);
	}
	candidates.sort((a, b) => a.length - b.length);
	return candidates;
}

/** 找到该会话已经存在的归档夹（清单丢失时按 `<任意><分隔符><8位ID>` 反查）。 */
async function discoverArchiveDir(workspacePath, sessionId, knownDir) {
	if (knownDir && await isDirectory(path.join(workspacePath, knownDir))) return knownDir;
	const candidates = await discoverArchiveDirs(workspacePath, sessionId);
	return candidates[0];
}

/** 递归把 from 目录里的内容并进 to 目录（同名文件另起名字，不覆盖）。 */
async function mergeDirInto(fromAbs, toAbs) {
	let entries = [];
	try { entries = await fsp.readdir(fromAbs, { withFileTypes: true }); } catch { return; }
	for (const entry of entries) {
		const source = path.join(fromAbs, entry.name);
		let target = path.join(toAbs, entry.name);
		if (await pathExists(target)) {
			const sourceIsDir = entry.isDirectory();
			const targetStat = await fsp.lstat(target).catch(() => null);
			if (sourceIsDir && targetStat?.isDirectory()) {
				await mergeDirInto(source, target);
				continue;
			}
			if (sourceIsDir) {
				// 目标同名的是文件：整个目录另起名字
				target = await uniquePath(path.join(toAbs, `${entry.name}-dir`));
				await movePath(source, target);
				continue;
			}
			const parsed = path.parse(entry.name);
			target = await uniquePath(path.join(toAbs, `${parsed.name} (2)${parsed.ext}`));
			await movePath(source, target);
			continue;
		}
		await movePath(source, target);
	}
	try { await fsp.rm(fromAbs, { recursive: true, force: true }); } catch { }
}

async function uniquePath(candidate) {
	let next = candidate;
	let index = 2;
	while (await pathExists(next)) {
		const parsed = path.parse(candidate);
		next = path.join(parsed.dir, `${parsed.name}-${index}${parsed.ext}`);
		index += 1;
		if (index > 99) break;
	}
	return next;
}

/** 同一个会话可能因为历史 / 手工操作留下多个归档夹：全部并进 keepDir，避免「重复文件夹」。 */
async function mergeDuplicateArchives(workspacePath, keepDir, extraDirs) {
	const merged = [];
	for (const extra of extraDirs) {
		if (extra === keepDir) continue;
		const fromAbs = path.join(workspacePath, extra);
		const toAbs = path.join(workspacePath, keepDir);
		if (!(await isDirectory(fromAbs))) continue;
		await fsp.mkdir(toAbs, { recursive: true });
		await mergeDirInto(fromAbs, toAbs);
		merged.push(extra);
	}
	return merged;
}

function uniqueDirName(workspacePath, desired, taken) {
	const occupied = new Set(taken);
	let candidate = desired;
	let index = 2;
	while (occupied.has(candidate) || fs.existsSync(path.join(workspacePath, candidate))) {
		candidate = `${desired}-${index}`;
		index += 1;
		if (index > 99) throw new Error(`无法为归档夹生成唯一名称：${desired}`);
	}
	return candidate;
}

async function moveIntoArchive(sourceAbs, destAbs) {
	await fsp.mkdir(path.dirname(destAbs), { recursive: true });
	try {
		await fsp.rename(sourceAbs, destAbs);
		return;
	} catch (err) {
		if (err?.code !== 'EXDEV') throw err;
	}
	// 跨卷：目录要递归复制，文件直接复制
	const st = await fsp.lstat(sourceAbs);
	if (st.isDirectory()) {
		await fsp.cp(sourceAbs, destAbs, { recursive: true, force: true, errorOnExist: false });
		await fsp.rm(sourceAbs, { recursive: true, force: true });
		return;
	}
	await fsp.copyFile(sourceAbs, destAbs);
	await fsp.unlink(sourceAbs);
}

/** 在原路径放相对符号链接：工作区整体搬走也不会断。 */
async function placeLink(linkAbs, destAbs) {
	await fsp.mkdir(path.dirname(linkAbs), { recursive: true });
	const target = path.relative(path.dirname(linkAbs), destAbs) || path.basename(destAbs);
	await fsp.symlink(target, linkAbs);
}

async function repairLink(linkAbs, destAbs) {
	let st;
	try { st = await fsp.lstat(linkAbs); } catch { st = undefined; }
	if (st && !st.isSymbolicLink()) return false; // 用户已经在原路径放了别的东西，不动
	if (st) {
		let current;
		try { current = path.resolve(path.dirname(linkAbs), await fsp.readlink(linkAbs)); } catch { current = undefined; }
		if (current === path.resolve(destAbs)) return false; // 已指向正确位置
		await fsp.unlink(linkAbs);
	}
	await placeLink(linkAbs, destAbs);
	return true;
}

/** 扫描工作区里指向某个归档夹的符号链接（清单丢失时靠它恢复链接表）。 */
async function findLinksInto(workspacePath, folderAbs, limit = 20000) {
	const archiveAbs = path.resolve(folderAbs);
	const found = [];
	const stack = [''];
	while (stack.length > 0 && found.length < limit) {
		const rel = stack.pop();
		let entries;
		try { entries = await fsp.readdir(path.join(workspacePath, rel), { withFileTypes: true }); } catch { continue; }
		for (const entry of entries) {
			const childRel = rel ? path.join(rel, entry.name) : entry.name;
			if (IGNORED_DIRS.has(entry.name)) continue;
			if (entry.isSymbolicLink()) {
				const linkAbs = path.join(workspacePath, childRel);
				let target;
				try { target = path.resolve(path.dirname(linkAbs), await fsp.readlink(linkAbs)); } catch { continue; }
				const inside = relativeInside(archiveAbs, target);
				if (inside !== undefined) found.push({ link: childRel, rel: inside });
				continue;
			}
			if (entry.isDirectory()) {
				if (ARCHIVE_RE.test(entry.name)) continue;
				stack.push(childRel);
			}
		}
	}
	return found;
}

/** 归档夹改名：先收集链接（清单 ∪ 现场发现），再改名，最后把每条链接重新指向新位置。 */
async function renameArchiveDir(workspacePath, fromFolder, toFolder, entry) {
	const fromAbs = path.join(workspacePath, fromFolder);
	const toAbs = path.join(workspacePath, toFolder);
	const links = new Map();
	for (const link of entry?.links ?? []) {
		if (typeof link?.link === 'string' && typeof link?.rel === 'string') {
			links.set(link.link, { ...link, root: link.root ?? workspacePath });
		}
	}
	for (const found of await findLinksInto(workspacePath, fromAbs)) {
		if (!links.has(found.link)) links.set(found.link, { link: found.link, rel: found.rel, root: workspacePath });
	}
	await fsp.rename(fromAbs, toAbs);
	const merged = [];
	for (const link of links.values()) {
		const linkAbs = path.join(link.root ?? workspacePath, link.link);
		const destAbs = path.join(toAbs, link.rel);
		if (link.converted === true) {
			// 默认模式（真实移动、工作区不留链接）：只更新记录，不再造链接
			merged.push({ ...link, archivedAt: destAbs });
			continue;
		}
		try {
			await repairLink(linkAbs, destAbs);
			merged.push(link);
		} catch { /* 单条链接修不好不影响整体，且不再记为已整理链接 */ }
	}
	return merged;
}

/**
 * 会话换了工作区（workspace mover 把它移到别的工作区）：
 * 归档夹整体搬到新工作区根目录，原路径的符号链接改指新位置，清单条目迁到新工作区。
 * 返回一条迁移记录；没有迁移时返回 null。
 */
async function migrateSessionArchive(sessionId, target, manifests, workspacesById, options = {}) {
	const targetManifest = ensureManifest(manifests, target);
	let ownerId;
	let ownerEntry;
	for (const [workspaceId, manifest] of manifests) {
		if (workspaceId === target.id) continue;
		const entry = manifest.sessions?.[sessionId];
		// 其它工作区里的条目可能只是「外来找人」的扫描记录（foreign: true），
		// 不代表会话搬到了那个工作区，不能当成本会话的归档所有者来搬归档夹。
		if (entry && entry.foreign !== true) { ownerId = workspaceId; ownerEntry = entry; break; }
	}
	if (ownerId === undefined || !ownerEntry) return null;

	const ownerManifest = manifests.get(ownerId);
	const ownerPath = workspacesById.get(ownerId)?.path ?? ownerManifest?.workspace?.path ?? '';
	const record = {
		sessionId,
		fromWorkspaceId: ownerId,
		fromPath: ownerPath,
		toWorkspaceId: target.id,
		toPath: target.path,
		previousFolder: ownerEntry.folder ?? '',
		folder: ownerEntry.folder ?? '',
		links: 0,
		moved: false,
		pending: false,
		error: ''
	};

	const folder = ownerPath ? await discoverArchiveDir(ownerPath, sessionId, ownerEntry.folder) : undefined;
	const sourceAbs = folder ? path.join(ownerPath, folder) : '';
	const hasFolder = folder !== undefined && (await isDirectory(sourceAbs));

	if (options.preview) {
		record.folder = folder ?? '';
		record.pending = true;
		return record;
	}

	// 先摘条目，再动文件：中途失败时尽量保持清单与磁盘一致
	delete ownerManifest.sessions[sessionId];
	const entry = {
		...ownerEntry,
		files: [],
		filesRoot: target.path,
		revision: '',
		scannedAt: 0
	};
	entry.links = Array.isArray(ownerEntry.links)
		? ownerEntry.links
			.filter((link) => typeof link?.link === 'string' && typeof link?.rel === 'string')
			.map((link) => ({ ...link, root: link.root ?? ownerPath }))
		: [];
	targetManifest.sessions[sessionId] = entry;
	if (!hasFolder) return record;

	// 搬之前先把链接收集齐（搬走后原地扫描就找不到了）
	const linkMap = new Map();
	for (const link of entry.links) linkMap.set(`${link.root}\u0000${link.link}`, link);
	for (const found of await findLinksInto(ownerPath, sourceAbs)) {
		const key = `${ownerPath}\u0000${found.link}`;
		if (!linkMap.has(key)) linkMap.set(key, { link: found.link, rel: found.rel, root: ownerPath });
	}

	const taken = new Set(await listArchiveDirs(target.path));
	const desired = folderNameFor(entry.title || ownerEntry.title || sessionId, sessionId);
	const name = uniqueDirName(target.path, desired, taken);
	const destAbs = path.join(target.path, name);
	try {
		await moveIntoArchive(sourceAbs, destAbs);
	} catch (err) {
		record.error = String(err?.message ?? err);
		delete targetManifest.sessions[sessionId];
		ownerManifest.sessions[sessionId] = ownerEntry;
		return record;
	}

	entry.folder = name;
	record.folder = name;
	record.moved = true;
	queueRewrite(options, sessionId, sourceAbs, destAbs);
	for (const link of linkMap.values()) {
		const linkDest = path.join(destAbs, link.rel);
		if (link.converted === true) continue;
		const linkAbs = path.join(link.root, link.link);
		try {
			if (await repairLink(linkAbs, linkDest)) record.links += 1;
		} catch { /* 单条链接失败不影响整体 */ }
	}
	entry.links = [...linkMap.values()];
	return record;
}


/** 从指定目录开始向上收空目录；只删空目录（含只剩 .DS_Store 的），不碰任何真实文件。 */
async function pruneEmptyDirChain(dirAbs, workspacePath, folderAbs) {
	const stop = path.resolve(workspacePath);
	const guard = folderAbs ? path.resolve(folderAbs) : '';
	let dir = path.resolve(dirAbs);
	while (dir.startsWith(stop + path.sep) && (guard === '' || !(dir === guard || dir.startsWith(guard + path.sep)))) {
		let entries = [];
		try { entries = await fsp.readdir(dir); } catch { dir = path.dirname(dir); continue; }
		if (entries.some((name) => name !== '.DS_Store')) break;
		for (const name of entries) {
			try { await fsp.unlink(path.join(dir, name)); } catch { /* 忽略 */ }
		}
		try { await fsp.rmdir(dir); } catch { break; }
		dir = path.dirname(dir);
	}
}

/** 归档后把已经变空的父目录一起收掉，保持工作区干净（只删空目录，不碰任何文件）。 */
async function pruneEmptyDirs(fromAbs, workspacePath, folderAbs) {
	await pruneEmptyDirChain(path.dirname(path.resolve(fromAbs)), workspacePath, folderAbs);
}


/** 把已被整理走的文件的原目录（含只剩 .DS_Store 的）一并收掉，避免工作区留下空壳目录。 */

/** 目录整体被收走时，把会话里对旧目录的引用改到归档夹里的同名目录（只在该目录确实已不存在时）。 */
async function queueDirRewrites(options, sessionId, workspacePath, folderAbs, rels, entry) {
	if (!folderAbs) return;
	const done = Array.isArray(entry?.dirRewrites) ? entry.dirRewrites : [];
	for (const rel of new Set(rels)) {
		if (!rel) continue;
		let dir = path.dirname(rel);
		while (dir && dir !== '.' && dir !== path.sep && !dir.startsWith('..')) {
			const abs = path.join(workspacePath, dir);
			if (await fileExists(abs)) break;
			const destAbs = path.join(folderAbs, dir);
			if (await fileExists(destAbs) && !done.includes(abs)) {
				queueRewrite(options, sessionId, abs, destAbs);
				done.push(abs);
			}
			dir = path.dirname(dir);
		}
	}
	if (entry && done.length > 0) entry.dirRewrites = done;
}

async function pruneSessionLeftovers(workspacePath, folderAbs, rels) {
	for (const rel of new Set(rels)) {
		if (!rel) continue;
		const abs = path.join(workspacePath, rel);
		if (await fileExists(abs)) continue;
		try { await pruneEmptyDirs(abs, workspacePath, folderAbs); } catch { /* 忽略 */ }
	}
}

async function dedupeDest(destAbs) {
	if (!(await pathExists(destAbs))) return destAbs;
	const ext = path.extname(destAbs);
	const stem = destAbs.slice(0, destAbs.length - ext.length);
	for (let i = 2; i < 100; i += 1) {
		const candidate = `${stem}-${i}${ext}`;
		if (!(await pathExists(candidate))) return candidate;
	}
	throw new Error(`目标文件重名过多：${destAbs}`);
}
//#endregion

//#region 扫描与执行
async function sessionIsRunning(ctx, sessionId) {
	const agents = peekService(ctx, 'agents');
	try {
		const agent = agents?.get?.(sessionId);
		return agent?.status === 'running';
	} catch {
		return false;
	}
}

/**
 * 子会话（subagent）按根父会话分组。
 * 子会话不会出现在工作区 registry 里，归档时必须跟着父会话走，否则它写出的文件
 * 永远留在工作区根部。返回 Map<根父会话 id, 直接/间接子会话 id[]>。
 */
function buildChildSessionIndex(snapshots) {
	const childrenByParent = new Map();
	for (const [sessionId, snapshot] of snapshots) {
		const parent = snapshot?.header?.parentSession;
		if (typeof parent !== 'string' || parent === '' || parent === sessionId) continue;
		let root = parent;
		const seen = new Set([sessionId]);
		while (root !== '' && !seen.has(root)) {
			const next = snapshots.get(root)?.header?.parentSession;
			if (typeof next !== 'string' || next === '' || next === root) break;
			seen.add(root);
			root = next;
		}
		if (root === sessionId || root === '') continue;
		const list = childrenByParent.get(root);
		if (list) list.push(sessionId);
		else childrenByParent.set(root, [sessionId]);
	}
	return childrenByParent;
}

/** 子会话的 cwd 是否落在父会话工作区内。 */
function childCwdInside(workspacePath, snapshot) {
	const cwd = snapshot?.header?.cwd;
	if (typeof cwd !== 'string' || cwd === '') return false;
	const abs = path.resolve(cwd);
	const root = path.resolve(workspacePath);
	return abs === root || relativeInside(root, abs) !== undefined;
}

/** 过滤：只要工作区内的真实文件，跳过归档夹内部 / 忽略目录 / 符号链接。 */
let PROTECTED_ROOTS = null;

// 受保护的目录：本插件自己 + profile 里以 link: 安装的其它插件源码。
// 这些文件即便被某个会话写出过也不整理，否则源码被搬走会让 profile 的
// node_modules 链接断链、下次启动直接加载失败（本项目自己踩过一次）。
async function ensureProtectedRoots() {
	if (PROTECTED_ROOTS !== null) return PROTECTED_ROOTS;
	const roots = new Set();
	if (SELF_ROOT !== '') roots.add(path.resolve(SELF_ROOT));
	const profiles = path.join(homeDir(), 'profiles');
	let profileNames = [];
	try { profileNames = await fsp.readdir(profiles); } catch { profileNames = []; }
	for (const profileName of profileNames) {
		const modules = path.join(profiles, profileName, 'node_modules');
		let entries = [];
		try { entries = await fsp.readdir(modules); } catch { continue; }
		const names = [];
		for (const entry of entries) {
			if (entry.startsWith('.')) continue;
			if (entry.startsWith('@')) {
				let scoped = [];
				try { scoped = await fsp.readdir(path.join(modules, entry)); } catch { scoped = []; }
				for (const child of scoped) names.push(path.join(entry, child));
			} else {
				names.push(entry);
			}
		}
		for (const name of names) {
			const abs = path.join(modules, name);
			try {
				const stat = await fsp.lstat(abs);
				const real = stat.isSymbolicLink() ? await fsp.realpath(abs) : abs;
				if (!real || real.split(path.sep).includes('node_modules')) continue;
				if (await isDirectory(real)) roots.add(path.resolve(real));
			} catch { /* 单个条目失败忽略 */ }
		}
	}
	PROTECTED_ROOTS = [...roots];
	return PROTECTED_ROOTS;
}

function insideProtected(abs, roots) {
	for (const root of roots) {
		if (abs === root || abs.startsWith(root + path.sep)) return true;
	}
	return false;
}

const SHELL_TOOL_NAMES = new Set(['bash', 'shell', 'sh', 'run_command', 'exec_command', 'terminal']);
const SHELL_COMMAND_FIELDS = ['command', 'cmd', 'script', 'input'];

/** 展开 {a,b,c} 这类简单花括号（只处理一层，够覆盖 mkdir -p dir/{a,b}）。 */
function expandBraces(token) {
	const match = /\{([^{}]*,[^{}]*)\}/.exec(token);
	if (!match) return [token];
	const out = [];
	for (const part of match[1].split(',')) {
		out.push(...expandBraces(`${token.slice(0, match.index)}${part}${token.slice(match.index + match[0].length)}`));
	}
	return out;
}

/** 跟随命令里的 cd，算出这条命令实际的工作目录。 */
function shellBaseDir(baseDir, command) {
	let dir = baseDir;
	for (const m of String(command ?? '').matchAll(/\bcd\s+("(?:[^"\\]|\\.)*"|'[^']*'|[^\s;&|]+)/g)) {
		let token = m[1].trim();
		if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) token = token.slice(1, -1).trim();
		if (token === '' || token === '-' || token.startsWith('$') || token === '~') continue;
		dir = path.isAbsolute(token) ? path.normalize(token) : path.resolve(dir, token);
	}
	return dir;
}

/** 把一条复合命令切成「按顺序执行」的片段：分号、`&&`、`||`、换行都是执行边界。 */
function splitShellSegments(command) {
	const text = String(command ?? '').replace(/\\\r?\n/g, ' ');
	return text.split(/\s*(?:&&|\|\||;)\s*|\r?\n/).map((part) => part.trim()).filter((part) => part !== '');
}

/** 从 shell 命令文本里尽量提取「会被写到磁盘的路径」。
 *  每个候选都带上「该片段开始时的 cwd」，避免 `mkdir X && cd X` 这种命令把 X 解析到 X 里面去。 */
function shellOutputPaths(command, baseDir) {
	if (typeof command !== 'string' || command.trim() === '') return [];
	const text = command.replace(/\\\r?\n/g, ' ');
	const found = [];
	const seen = new Set();
	let segmentBaseDir = baseDir;
	let cwdBefore = baseDir;
	const push = (raw, isDir, transferFrom) => {
		if (typeof raw !== 'string') return;
		let token = raw.trim();
		if ((token.startsWith('"') && token.endsWith('"') && token.length > 1) || (token.startsWith("'") && token.endsWith("'") && token.length > 1)) {
			token = token.slice(1, -1).trim();
		}
		if (token === '') return;
		if (token.startsWith('$') || token.startsWith('>') || token.startsWith('<') || token.startsWith('&')) return;
		if (token.startsWith('/dev/') || token.startsWith('/proc/')) return;
		if (/^[0-9]+$/.test(token)) return;
		if (token.includes('*') || token.includes('{{') || token.includes('$(') || token.includes('`')) return;
		for (const variant of expandBraces(token)) {
			if (variant === '') continue;
			const key = `${variant}\u0000${isDir ? 1 : 0}\u0000${transferFrom ?? ''}`;
			if (seen.has(key)) continue;
			seen.add(key);
			found.push({
				value: variant,
				dir: isDir === true,
				baseDir: segmentBaseDir,
				...(typeof transferFrom === 'string' && transferFrom !== '' ? { transferFrom } : {})
			});
		}
	};
	for (const segment of splitShellSegments(command)) {
		const segText = segment;
		segmentBaseDir = cwdBefore;
		// 重定向：> f、>> f、2> f、&> f（排除 2>&1 / >&2）
		for (const m of segText.matchAll(/(?:^|[\s;|&()])(?:[0-9]?>>?|&>)\s*("(?:[^"\\]|\\.)*"|'[^']*'|[^\s;&|<>()]+)/g)) push(m[1], false);
		// tee [-a] f
		for (const m of segText.matchAll(/\btee\s+(?:-[a-zA-Z]+\s+)*("[^"]*"|'[^']*'|[^\s;&|<>()]+)/g)) push(m[1], false);
		// touch f...
		for (const m of segText.matchAll(/\btouch\s+((?:-[a-zA-Z]+\s+)*)([^;&|]+)/g)) {
			for (const token of m[2].split(/\s+/)) push(token, false);
		}
		// mkdir [-p] d...（顺带认领父目录：mkdir -p a/{b,c} 里 a 也是会话创建的）
		for (const m of segText.matchAll(/\bmkdir\s+((?:-[a-zA-Z]+\s+)*)([^;&|]+)/g)) {
			for (const token of m[2].split(/\s+/)) {
				push(token, true);
				const parent = path.posix.dirname(token.replace(/\/+$/, ''));
				if (parent !== '.' && parent !== '/' && parent !== '' && !parent.includes('{') && !parent.includes('$')) push(parent, true);
			}
		}
		// mv 的目标（最后一个非选项参数）：记下源路径，供扫描时区分「改名」和「移动进目录」
		for (const m of segText.matchAll(/\bmv\s+((?:-[a-zA-Z]+\s+)*)([^;&|]+)/g)) {
			const tokens = m[2].split(/\s+/).map((token) => token.trim()).filter((token) => token !== '' && !token.startsWith('-'));
			if (tokens.length < 2) continue;
			const dest = tokens[tokens.length - 1];
			const sources = tokens.slice(0, -1);
			push(dest, false, sources.length === 1 ? sources[0] : undefined);
		}
		// cp/install 的目标（最后一个非选项参数）：记录唯一源路径，目标若是目录则只收被复制的那个条目
		for (const m of segText.matchAll(/\b(?:cp|install)\s+((?:-[a-zA-Z]+\s+)*)([^;&|]+)/g)) {
			const tokens = m[2].split(/\s+/).map((token) => token.trim()).filter((token) => token !== '' && !token.startsWith('-'));
			if (tokens.length < 2) continue;
			const dest = tokens[tokens.length - 1];
			const sources = tokens.slice(0, -1);
			push(dest, false, sources.length === 1 ? sources[0] : undefined);
		}
		// rsync 的目标（最后一个非选项参数）：源可能是 `src/`（复制内容而非目录名），不按单文件归属
		for (const m of segText.matchAll(/\brsync\s+((?:-[a-zA-Z]+\s+)*)([^;&|]+)/g)) {
			const tokens = m[2].split(/\s+/).map((token) => token.trim()).filter((token) => token !== '' && !token.startsWith('-'));
			if (tokens.length >= 2) push(tokens[tokens.length - 1], false);
		}
		// pip install --target d（python3 -m pip / uv pip）：把依赖目录当成会话创建的目标目录
		for (const m of segText.matchAll(/\b(?:python[0-9.]*\s+-m\s+)?(?:uv\s+)?pip[0-9.]*\s+install\b([^;&|]*)/g)) {
			const target = m[1].match(/--target(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/);
			if (target) push(target[1] ?? target[2] ?? target[3], true);
		}
		// pdftotext [options] input output：输出文件是最后一个位置参数
		for (const m of segText.matchAll(/\bpdftotext\s+((?:-[a-zA-Z]+\s+)*)([^;&|]+)/g)) {
			const tokens = m[2].split(/\s+/).map((token) => token.trim()).filter((token) => token !== '' && !token.startsWith('-'));
			if (tokens.length >= 2) push(tokens[tokens.length - 1], false);
		}
		// pandoc/curl/wget 的 -o/--output/-O 目标
		for (const m of segText.matchAll(/\b(?:pandoc|curl|wget)\b[^;&|]*?\s(?:-o|--output|-O)(?:\s+|=)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s;&|]+)/g)) push(m[1], false);

		cwdBefore = shellBaseDir(cwdBefore, segment);
	}
	return found;
}

/** 把「会话创建过的目录」递归展开成文件；只收会话开始之后被写过的文件。 */
async function cleanupJunkUnder(dirAbs) {
	let entries = [];
	try { entries = await fsp.readdir(dirAbs, { withFileTypes: true }); } catch { return; }
	for (const entry of entries) {
		const abs = path.join(dirAbs, entry.name);
		if (entry.isDirectory()) {
			if (IGNORED_DIRS.has(entry.name) || isJunkDir(entry.name)) { await fsp.rm(abs, { recursive: true, force: true }).catch(() => {}); continue; }
			await cleanupJunkUnder(abs);
			continue;
		}
		if (entry.isSymbolicLink()) {
			// 缓存目录里常见指向已不存在文件的相对链接（例如 fontconfig 的 cache-12）；
			// 悬空链接删掉才能把空目录收干净，指向真实文件的链接保持不动。
			try { await fsp.stat(abs); } catch { await fsp.unlink(abs).catch(() => {}); }
			continue;
		}
		if (!entry.isFile()) continue;
		if (JUNK_FILES.has(entry.name) || /\.py[co]$/.test(entry.name)) await fsp.unlink(abs).catch(() => {});
	}
	await fsp.rmdir(dirAbs).catch(() => {});
}

/** 目录里（最多三层）最新的 mtime；用来判断这个临时目录是不是还在被使用。 */
async function recentMtimeMs(dirAbs, depth = 0) {
	let newest = 0;
	let entries = [];
	try { entries = await fsp.readdir(dirAbs, { withFileTypes: true }); } catch { return newest; }
	for (const entry of entries) {
		const abs = path.join(dirAbs, entry.name);
		try { const stat = await fsp.stat(abs); if (stat.mtimeMs > newest) newest = stat.mtimeMs; } catch { continue; }
		if (entry.isDirectory() && depth < 2) {
			const inner = await recentMtimeMs(abs, depth + 1);
			if (inner > newest) newest = inner;
		}
	}
	return newest;
}

/** Office 套件内部媒体图命名（解包/抽图临时目录里的 `image1.png` 等）。 */
const MEDIA_IMAGE_RE = /^image\d+\.(?:png|jpe?g|gif|emf|wmf)$/i;

/**
 * 识别 Office 工具在根部留下的「无主工作临时目录」——没有会话日志认领、内容都能从源文件重新生成：
 * ① 渲染输出：`manifest.json` 带 `rasterEngine`/`inputPath`/`sourceSha256`（office render 的产物清单）；
 * ② OOXML 解包：`[Content_Types].xml` + `_rels/` + `ppt|word|xl`；
 * ③ 媒体抽图：目录里只有 `imageN.png` 这类 Office 内部命名的图片。
 */
async function isRegenerableOfficeTemp(dirAbs) {
	let entries = [];
	try { entries = await fsp.readdir(dirAbs, { withFileTypes: true }); } catch { return false; }
	const manifest = entries.find((entry) => entry.isFile() && entry.name === 'manifest.json');
	if (manifest) {
		try {
			const parsed = JSON.parse(await fsp.readFile(path.join(dirAbs, 'manifest.json'), 'utf8'));
			if (parsed && typeof parsed === 'object' && parsed.rasterEngine && parsed.inputPath && parsed.sourceSha256) return true;
		} catch { /* 不是渲染 manifest，继续看其它特征 */ }
	}
	const has = (name, kind) => entries.some((entry) => entry.name === name && (kind === 'dir' ? entry.isDirectory() : entry.isFile()));
	if (has('[Content_Types].xml', 'file') && has('_rels', 'dir') && ['ppt', 'word', 'xl'].some((n) => has(n, 'dir'))) return true;
	const files = entries.filter((entry) => entry.isFile());
	if (files.length > 0 && files.every((entry) => MEDIA_IMAGE_RE.test(entry.name))) return true;
	return false;
}

/**
 * 收掉工作区根部的临时缓存目录（`__pycache__`、`_chrome_profile`、`.dsh-office.*`，
 * 以及无主的 Office 渲染/解包/抽图临时目录）。
 * 只对「最近 5 分钟内没有任何写入」的目录动手，避免把正在跑的会话的缓存搬走；
 * 搬进回收站而不是删除，需要时可以从 `.tidy-trash` 里拿回来。
 */
async function cleanupRootJunk(workspacePath, options) {
	let entries = [];
	try { entries = await fsp.readdir(workspacePath, { withFileTypes: true }); } catch { return []; }
	const cooled = Date.now() - (options?.junkCoolMs ?? 5 * 60 * 1000);
	const protectedRoots = options?.protectedRoots ?? await ensureProtectedRoots();
	const names = [];
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const name = entry.name;
		const abs = path.join(workspacePath, name);
		let junk = ROOT_JUNK_DIRS.has(name) || ROOT_JUNK_DIR_RE.test(name) || isJunkDir(name);
		if (!junk && !name.startsWith('.') && !ARCHIVE_RE.test(name) && !IGNORED_DIRS.has(name)
			&& !protectedRoots.some((protectedRoot) => abs === protectedRoot || abs.startsWith(protectedRoot + path.sep))) {
			junk = await isRegenerableOfficeTemp(abs);
		}
		if (!junk) continue;
		if ((await recentMtimeMs(abs)) > cooled) continue;
		names.push(name);
		if (options?.preview) continue;
		await movePath(abs, path.join(trashDir(), `root-junk-${stamp}`, name)).catch(() => {});
	}
	return names;
}

async function collectDirFiles(dirAbs, workspacePath, sinceMs, files, windowEndMs = 0, protectedRoots = []) {
	const stack = [dirAbs];
	while (stack.length > 0 && files.size < MAX_FILES_PER_SESSION) {
		const current = stack.pop();
		let entries = [];
		try { entries = await fsp.readdir(current, { withFileTypes: true }); } catch { continue; }
		for (const entry of entries) {
			const abs = path.join(current, entry.name);
			if (entry.isDirectory()) {
				if (IGNORED_DIRS.has(entry.name) || isJunkDir(entry.name) || ARCHIVE_RE.test(entry.name)) continue;
				if (SELF_ROOT !== '' && (abs === SELF_ROOT || abs.startsWith(SELF_ROOT + path.sep))) continue;
				if (protectedRoots.length > 0 && insideProtected(abs, protectedRoots)) continue;
				stack.push(abs);
				continue;
			}
			if (!entry.isFile()) continue;
			let stat;
			try { stat = await fsp.stat(abs); } catch { continue; }
			if (sinceMs > 0 && stat.mtimeMs < sinceMs) continue;
			// 会话结束之后才出现的文件是别人后来写的：目录认领也必须卡时间窗上界，
			// 否则一个 `mkdir -p work` 就能把同目录下别的会话的新产物全部吸走。
			if (windowEndMs > 0 && stat.mtimeMs > windowEndMs) continue;
			const rel = relativeInside(workspacePath, abs);
			if (rel === undefined) continue;
			if (isJunkFile(rel)) continue;
			const segments = rel.split(path.sep);
			if (segments.slice(0, -1).some((segment) => ARCHIVE_RE.test(segment) || IGNORED_DIRS.has(segment))) continue;
			files.add(rel);
			if (files.size >= MAX_FILES_PER_SESSION) return;
		}
	}
}

async function resolveOwnedFiles(rawPaths, workspacePath, options = {}) {
	const sinceMs = Number.isFinite(options?.sinceMs) ? Number(options.sinceMs) : 0;
	const windowEndMs = Number.isFinite(options?.windowEndMs) ? Number(options.windowEndMs) : 0;
	// 其他已注册工作区的根（含嵌套工作区）：写到那里面的文件不归本工作区管，必须由那个工作区自己归档。
	const protectedRoots = Array.isArray(options?.protectedRoots) ? options.protectedRoots : [];
	const files = new Set();
	const dirs = new Set();
	let skippedOutside = 0;
	let skippedProtected = 0;
	const claimDir = async (candidate) => {
		if (!(await isDirectory(candidate))) return false;
		const candidateRel = relativeInside(workspacePath, candidate);
		if (candidateRel === undefined) return false;
		if (IGNORED_DIRS.has(candidateRel.split(path.sep).at(-1) ?? '')) return false;
		if (candidateRel.split(path.sep).some((segment) => ARCHIVE_RE.test(segment))) return false;
		if (protectedRoots.length > 0 && insideProtected(candidate, protectedRoots)) return false;
		dirs.add(candidateRel);
		await collectDirFiles(candidate, workspacePath, sinceMs, files, windowEndMs, protectedRoots);
		return true;
	};
	const claimFile = async (candidate) => {
		if (!(await isRealFile(candidate))) return false;
		if (windowEndMs > 0) {
			const stat = await fsp.stat(candidate).catch(() => null);
			if (!stat || stat.mtimeMs > windowEndMs) return false;
		}
		const candidateRel = relativeInside(workspacePath, candidate);
		if (candidateRel === undefined) return false;
		const segments = candidateRel.split(path.sep);
		if (segments.slice(0, -1).some((segment) => ARCHIVE_RE.test(segment) || IGNORED_DIRS.has(segment))) return false;
		if (IGNORED_DIRS.has(segments.at(-1)) || isJunkFile(candidateRel)) return false;
		files.add(candidateRel);
		return true;
	};
	for (const { value, baseDir, dir, transferFrom } of rawPaths) {
		const abs = path.isAbsolute(value) ? path.normalize(value) : path.resolve(baseDir, value);
		if (SELF_ROOT !== '' && (abs === SELF_ROOT || abs.startsWith(SELF_ROOT + path.sep))) continue;
		if (PROTECTED_ROOTS !== null && insideProtected(abs, PROTECTED_ROOTS)) { skippedProtected += 1; continue; }
		if (protectedRoots.length > 0 && insideProtected(abs, protectedRoots)) { skippedProtected += 1; continue; }
		const rel = relativeInside(workspacePath, abs);
		if (rel === undefined) { skippedOutside += 1; continue; }
		// mv 目标：只有源已经消失、且目标是目录时才按「改名」收整个目录；
		// 源还在（或目标不是目录）说明只是移动进某个目录，不能把目标目录整个算成会话产出。
		if (transferFrom) {
			const fromAbs = path.isAbsolute(transferFrom) ? path.normalize(transferFrom) : path.resolve(baseDir, transferFrom);
			if (await isDirectory(abs)) {
				const intoAbs = path.join(abs, path.basename(fromAbs));
				if (await isDirectory(intoAbs)) {
					await claimDir(intoAbs);
				} else if (await isRealFile(intoAbs)) {
					await claimFile(intoAbs);
				} else if (!(await pathExists(fromAbs))) {
					await claimDir(abs);
				}
				if (files.size >= MAX_FILES_PER_SESSION) break;
				continue;
			}
		}
		// shell 里 mkdir 出来的目录：把它本轮写过的文件一并算作会话产出
		if (dir === true) {
			await claimDir(abs);
			if (files.size >= MAX_FILES_PER_SESSION) break;
			continue;
		}
		await claimFile(abs);
		if (files.size >= MAX_FILES_PER_SESSION) break;
	}
	return { files: [...files], dirs: [...dirs], skippedOutside, skippedProtected };
}

function entryTitle(manifest, sessionId) {
	return manifest?.sessions?.[sessionId]?.title ?? '';
}

/**
 * 扫描子会话日志，找出它们写在父会话工作区里的真实文件。
 * 返回每个文件由哪些会话写出，移动时才能把这些会话的日志一起改写。
 */
async function collectChildOwnedFiles(ctx, workspacePath, childIds, snapshots, sinceMs, windowEndMs = 0, protectedRoots = []) {
	const fileSessions = new Map();
	const relsBySession = new Map();
	const dirs = new Set();
	let skippedOutside = 0;
	let errors = 0;
	for (const childId of childIds) {
		const snapshot = snapshots.get(childId);
		const cwd = typeof snapshot?.header?.cwd === 'string' && snapshot.header.cwd !== ''
			? path.resolve(snapshot.header.cwd)
			: workspacePath;
		let events;
		try {
			events = await readSessionEvents(ctx, childId);
		} catch {
			errors += 1;
			continue;
		}
		const summary = summarizeEvents(events, cwd);
		const owned = await resolveOwnedFiles(summary.rawPaths, workspacePath, { sinceMs, windowEndMs, protectedRoots });
		relsBySession.set(childId, owned.files.slice());
		for (const rel of owned.files) {
			const sources = fileSessions.get(rel);
			if (sources) sources.add(childId);
			else fileSessions.set(rel, new Set([childId]));
		}
		for (const rel of owned.dirs) dirs.add(rel);
		skippedOutside += owned.skippedOutside;
	}
	return { fileSessions, relsBySession, dirs: [...dirs], skippedOutside, errors };
}

// 项目目录被“部分归档”时会留下同名空壳/输入目录：归档夹里已经有同名目录，
// 工作区根部却还留着一份。把根部这份里尚未进入归档夹的文件补收过去，
// 既保留会话产物，也避免用户看到两个同名文件夹。
/** 兜底：脚本（Python/Node 等）在日志里留下绝对路径、但 shell 解析器认不出写法的根目录产物。
 *  反向查找：列出工作区根目录当前存在的直接文件，逐个检查其绝对路径是否出现在日志文本里；
 *  子串搜索对空格、引号、括号等一切分隔符都免疫（工作区路径本身常含空格）。
 *  只认根目录的直接文件，且 mtime 必须晚于会话开始，避免把会话读取的旧输入误收。 */
async function collectRootReferencedFiles(events, workspacePath, sinceMs, files) {
	const root = path.resolve(workspacePath);
	let names = [];
	try { names = await fsp.readdir(root); } catch { return 0; }
	if (names.length === 0) return 0;
	const chunks = [];
	collectEventStrings(events, chunks, 0);
	const text = chunks.join('\n').normalize('NFC');
	if (!text) return 0;
	// 只认「shell 命令文本」里出现过的相对文件名：读取类工具的路径参数不算（否则会把只被读过的文件也收走）
	const shellText = collectShellCommandText(events).normalize('NFC');
	// 脚本内容里写的相对文件名（`fs.writeFileSync(path.join(process.cwd(), 'x.json'))`）也算线索：
	// 这类产物在 shell 命令文本里往往只有脚本路径，没有产物名。
	const writeText = collectWriteContentText(events).normalize('NFC');
	let lastTime = 0;
	for (const event of events) if (typeof event?.time === 'number' && event.time > lastTime) lastTime = event.time;
	// 文件必须是在本会话活动期间产生的：后来的会话只是读过它，mtime 早于自己的开始时间，会被排除
	const windowEnd = lastTime > 0 ? lastTime + 5 * 60 * 1000 : 0;
	for (const name of names) {
		if (name === '.' || name === '..') continue;
		if (IGNORED_DIRS.has(name) || ARCHIVE_RE.test(name) || isJunkFile(name)) continue;
		const abs = path.join(root, name);
		const stat = await fsp.stat(abs).catch(() => null);
		if (!stat || !stat.isFile()) continue;
		if (sinceMs > 0 && stat.mtimeMs < sinceMs) continue;
		if (windowEnd > 0 && stat.mtimeMs > windowEnd) continue;
		const absoluteHit = text.includes(abs.normalize('NFC'));
		// 会话里用相对路径写出的文件（Python / Node 脚本、heredoc 生成）日志里只有文件名
		const bare = name.normalize('NFC');
		const relativeHit = !absoluteHit && bare.length >= 4
			&& ((shellText !== '' && mentionsBareName(shellText, bare)) || (writeText !== '' && mentionsBareName(writeText, bare)));
		if (!absoluteHit && !relativeHit) continue;
		// 调用方传入的是 resolveOwnedFiles 展开后的数组，不是 Set
		if (!files.includes(name)) files.push(name);
	}
}

/** 收集写文件类工具的正文：脚本里常出现它将要写出的相对文件名。 */
function collectWriteContentText(events) {
	const parts = [];
	// 最近的写文件调用优先：parts 上限一到就停，顺序收会让长会话后期的产物线索丢失。
	for (let i = events.length - 1; i >= 0; i -= 1) {
		const event = events[i];
		if (event?.type !== 'tool/call') continue;
		const name = String(event.data?.name ?? '').toLowerCase();
		if (SHELL_TOOL_NAMES.has(name) || !WRITE_TOOL_SUFFIX.test(name)) continue;
		let args = event.data?.arguments;
		if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
		if (!args || typeof args !== 'object') continue;
		for (const field of ['content', 'text', 'code', 'data']) {
			const value = args[field];
			if (typeof value === 'string' && value !== '') parts.push(value);
		}
		if (parts.length > 400) break;
	}
	return parts.join('\n');
}

/** 收集所有 shell 工具调用的命令文本（相对路径产物的唯一可信来源）。 */
function collectShellCommandText(events) {
	const parts = [];
	// 同 collectWriteContentText：从最近的一条命令往回收。
	for (let i = events.length - 1; i >= 0; i -= 1) {
		const event = events[i];
		if (event?.type !== 'tool/call') continue;
		const name = String(event.data?.name ?? '').toLowerCase();
		if (!SHELL_TOOL_NAMES.has(name)) continue;
		let args = event.data?.arguments;
		if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
		if (!args || typeof args !== 'object') args = {};
		for (const field of SHELL_COMMAND_FIELDS) {
			const value = args?.[field];
			if (typeof value === 'string' && value !== '') parts.push(value);
		}
		if (parts.length > 400) break;
	}
	return parts.join('\n');
}

/** 大文本里是否出现过这个裸文件名（前后必须是边界字符，避免 `a.html` 命中 `aa.html`）。 */
function mentionsBareName(text, name) {
	const before = new Set(['', ' ', '\t', '\n', '\r', '"', "'", '`', '(', '=', '/', '，', '、', ':', '：', '[', '{']);
	const after = new Set(['', ' ', '\t', '\n', '\r', '"', "'", '`', ')', ';', ',', '，', '。', '、', '&', '|', '<', '>', ']', '}']);
	let from = 0;
	while (from <= text.length) {
		const index = text.indexOf(name, from);
		if (index < 0) return false;
		const prev = index === 0 ? '' : text[index - 1];
		const nextIndex = index + name.length;
		const next = nextIndex >= text.length ? '' : text[nextIndex];
		if (before.has(prev) && after.has(next)) return true;
		from = index + 1;
	}
	return false;
}

/** 收集事件对象里的所有字符串（含嵌套 JSON 参数），拼成一个可搜索的大文本；超过上限就停止。 */
function collectEventStrings(value, out, depth) {
	if (depth > 24 || out.textLength > 4000000) return;
	if (typeof value === 'string') {
		out.push(value);
		out.textLength = (out.textLength || 0) + value.length;
		return;
	}
	if (Array.isArray(value)) {
		// 从最近的事件往回收：长会话的事件文本能到十几 MB，一旦撞到上限就停，
		// 顺序收会把「会话末尾才 create 的目录/文件」整段丢掉（工作区根部的临时产物都长在这段）。
		for (let i = value.length - 1; i >= 0; i -= 1) collectEventStrings(value[i], out, depth + 1);
		return;
	}
	if (value && typeof value === 'object') {
		for (const item of Object.values(value)) collectEventStrings(item, out, depth + 1);
	}
}

async function collectProjectDirLeftovers(workspacePath, folderAbs, sinceMs, sessionId, files, fileSessions, ownedDirs, protectedRoots, ownedRels = [], foreignRels = new Set(), options = {}) {
	const root = path.resolve(workspacePath);
	const archive = path.resolve(folderAbs);
	if (root === archive) return 0;
	// 没有会话时间窗时宁可不补收：sessionId 的清单条目可能是很久以前扫的，
	// 此时根部同名目录里的文件多半是别的会话后来写的，按「遗留产物」收走会偷走他人文件。
	const windowEndMs = Number(options.windowEndMs || 0);
	if (sinceMs <= 0 || windowEndMs <= 0) return 0;
	const duplicateRels = Array.isArray(options.duplicateRels) ? options.duplicateRels : null;
	const topEntries = await fsp.readdir(archive, { withFileTypes: true }).catch(() => []);
	const known = new Set(files);
	// 只补收「本会话已经归档过至少一个文件」的项目目录。否则两个会话共用同名目录时，
	// 会把对方目录里的文件也吸进当前归档夹。
	const ownedPrefixes = new Set();
	for (const rel of ownedRels) {
		if (typeof rel !== 'string' || rel === '') continue;
		const first = rel.split(path.sep)[0];
		if (first) ownedPrefixes.add(first);
	}
	let adopted = 0;
	const seenDirs = new Set();
	for (const top of topEntries) {
		if (!top.isDirectory() || IGNORED_DIRS.has(top.name) || ARCHIVE_RE.test(top.name)) continue;
		if (!ownedPrefixes.has(top.name)) continue;
		const topRel = top.name;
		const topSource = path.join(root, topRel);
		if (!(await isDirectory(topSource))) continue;
		const topStat = await fsp.stat(topSource).catch(() => null);
		if (!topStat) continue;
		// 目录本身是会话结束之后才建出来的：里面的文件必然不是本会话的产物。
		if (topStat.birthtimeMs > windowEndMs) continue;
		const stack = [topRel];
		while (stack.length > 0) {
			const rel = stack.pop();
			if (seenDirs.has(rel)) continue;
			seenDirs.add(rel);
			if (!ownedDirs.includes(rel)) ownedDirs.push(rel);
			const entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true }).catch(() => []);
			for (const entry of entries) {
				const childRel = path.join(rel, entry.name);
				if (entry.isDirectory()) {
					if (IGNORED_DIRS.has(entry.name) || ARCHIVE_RE.test(entry.name)) continue;
					stack.push(childRel);
					continue;
				}
				if (!entry.isFile() || isJunkFile(childRel) || known.has(childRel)) continue;
				if (foreignRels.has(childRel)) continue;
				const source = path.join(root, childRel);
				if (insideProtected(source, protectedRoots)) continue;
				const dest = path.join(archive, childRel);
				if (await pathExists(dest)) {
					// 归档夹里已经有同名文件：内容完全一致的根部副本是重复品（例如被反复复制/恢复回来的），
					// 记下来交给主流程安全清理；内容不同则绝不覆盖，留给用户确认。
					if (duplicateRels && await filesIdentical(source, dest)) {
						duplicateRels.push({ rel: childRel, destAbs: dest });
					}
					continue;
				}
				const stat = await fsp.stat(source).catch(() => null);
				if (!stat) continue;
				// 会话结束很久之后才出现的文件，是别的会话后来写的，绝不能收走。
				if (stat.mtimeMs > windowEndMs) continue;
				if (stat.mtimeMs < sinceMs) {
					// 压缩包解出的文件带着包内旧时间戳（如 1980-01-01），按 mtime 会被误判为
					// 「会话开始前就存在」而永远收不进归档；只要父目录在会话期间被写入过，
					// 就仍视为本会话的产物。
					const parentStat = await fsp.stat(path.dirname(source)).catch(() => null);
					if (!parentStat || parentStat.mtimeMs < sinceMs || parentStat.mtimeMs > windowEndMs) continue;
				}
				known.add(childRel);
				files.push(childRel);
				fileSessions.set(childRel, new Set([sessionId]));
				adopted += 1;
				if (files.length >= MAX_FILES_PER_SESSION) return adopted;
			}
		}
	}
	return adopted;
}

/** 遗留目录认领用的提示：本会话的命令文本（判断旧文件是否被点名）与只读引用集合。 */
function collectStrayHints(events, baseCwd) {
	const hints = { shellText: '', readRefs: new Set() };
	for (const event of events) {
		if (event?.type !== 'tool/call') continue;
		const name = event?.data?.name;
		if (typeof name !== 'string') continue;
		let args;
		try { args = JSON.parse(event?.data?.arguments ?? '{}'); } catch { continue; }
		if (!args || typeof args !== 'object') continue;
		if (SHELL_TOOL_NAMES.has(name)) {
			for (const field of SHELL_COMMAND_FIELDS) {
				if (typeof args[field] === 'string' && args[field].trim() !== '') {
					hints.shellText += ' ' + args[field].normalize('NFC');
					break;
				}
			}
		}
		if (name === 'read' || name === 'view' || name === 'cat') {
			for (const field of ['file_path', 'path', 'target', 'file']) {
				const value = args[field];
				if (typeof value !== 'string' || value.trim() === '') continue;
				const abs = path.isAbsolute(value) ? path.resolve(value) : path.resolve(baseCwd ?? '.', value);
				hints.readRefs.add(abs.normalize('NFC'));
			}
		}
	}
	return hints;
}

/** 统计 needle 在 text 里出现的次数（不重叠）。 */
function countOccurrences(text, needle) {
	if (!needle) return 0;
	let count = 0;
	let index = 0;
	while ((index = text.indexOf(needle, index)) !== -1) {
		count += 1;
		index += needle.length;
	}
	return count;
}

/** 工作区根部「不是归档夹」的遗留项目目录（会话自己 mkdir 出来的 `1109 指标三级映射`、`_bin` 之类）。 */
async function listStrayProjectDirs(workspacePath, protectedRoots) {
	const root = path.resolve(workspacePath);
	const out = [];
	let entries = [];
	try { entries = await fsp.readdir(root, { withFileTypes: true }); } catch { return out; }
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const name = entry.name;
		if (name.startsWith('.')) continue;
		if (IGNORED_DIRS.has(name) || ROOT_JUNK_DIRS.has(name) || ROOT_JUNK_DIR_RE.test(name)) continue;
		if (isJunkDir(name) || ARCHIVE_RE.test(name)) continue;
		const abs = path.join(root, name);
		if ((protectedRoots ?? []).some((protectedRoot) => abs === protectedRoot || abs.startsWith(protectedRoot + path.sep))) continue;
		out.push({ rel: name, abs });
	}
	return out;
}

/** 两个文件内容是否完全一致（大小不同直接否；小文件读入比较，大文件流式 SHA-256）。 */
async function filesIdentical(a, b) {
	try {
		const [sa, sb] = await Promise.all([fsp.stat(a), fsp.stat(b)]);
		if (!sa.isFile() || !sb.isFile() || sa.size !== sb.size) return false;
		if (sa.size > 8 * 1024 * 1024) {
			const hash = (target) => new Promise((resolve, reject) => {
				const sum = createHash('sha256');
				const stream = fs.createReadStream(target);
				stream.on('data', (chunk) => sum.update(chunk));
				stream.on('end', () => resolve(sum.digest('hex')));
				stream.on('error', reject);
			});
			const [ha, hb] = await Promise.all([hash(a), hash(b)]);
			return ha === hb;
		}
		const [ba, bb] = await Promise.all([fsp.readFile(a), fsp.readFile(b)]);
		return ba.equals(bb);
	} catch {
		return false;
	}
}

/** 遗留目录里的文件，与「同一次写入后的文件出现时间」允许的最大偏差。 */
const STRAY_TEMPORAL_WINDOW_MS = 10 * 60 * 1000;

/** 一个绝对路径（或 cwd）属于哪个工作区：取包含它的最深工作区根，嵌套工作区因此优先于父工作区。 */
function deepestWorkspaceForPath(target, workspaces) {
	if (typeof target !== 'string' || target === '' || !path.isAbsolute(target)) return null;
	const abs = path.resolve(target);
	let best = null;
	let bestLength = -1;
	for (const workspace of workspaces ?? []) {
		if (typeof workspace?.path !== 'string' || workspace.path === '') continue;
		const root = path.resolve(workspace.path);
		if (abs !== root && !abs.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) continue;
		if (root.length > bestLength) { best = workspace; bestLength = root.length; }
	}
	return best;
}

/** 预先读一遍所有注册会话的日志摘要（标题/写入路径/工具活动 cwd 与时间），供遗留目录归属判断。 */
async function buildSessionCatalog(ctx, snapshots, registeredIds, watchDirs = [], cache = null, options = {}) {
	const catalog = new Map();
	const skipRunning = options.skipRunning === true;
	for (const sessionId of registeredIds) {
		const snapshot = snapshots.get(sessionId);
		if (!snapshot) continue;
		// 没有遗留目录要归属时，运行中的会话不会参与任何整理决策（后面直接跳过），
		// 不必为了它重读正在增长的日志并刷新摘要缓存。
		if (skipRunning && await sessionIsRunning(ctx, sessionId)) continue;
		const revision = String(snapshot?.revision ?? '');
		const baseCwd = typeof snapshot?.header?.cwd === 'string' && snapshot.header.cwd !== '' ? snapshot.header.cwd : '';
		let analyzed = cachedBaseSummary(cache, sessionId, revision, baseCwd);
		if (!analyzed) {
			let events;
			try { events = await readSessionEvents(ctx, sessionId); } catch { continue; }
			analyzed = analyzeEvents(events, baseCwd);
			rememberBaseSummary(cache, sessionId, revision, baseCwd, analyzed);
		}
		catalog.set(sessionId, summarizeAnalyzed(analyzed, watchDirs));
	}
	return catalog;
}

/**
 * 外来找人：会话注册在别的（顶层/嵌套）工作区，但它的写入或工具 cwd 落在当前工作区。
 * 返回 Map<workspaceId, Set<sessionId>>。这样工作区根部别的会话写出来的文件也能找到主人。
 */
function buildWorkspaceMatcher(workspaces) {
	const prepared = [];
	for (const workspace of workspaces ?? []) {
		if (typeof workspace?.path !== 'string' || workspace.path === '') continue;
		const root = path.resolve(workspace.path);
		prepared.push({ workspace, root, prefix: root.endsWith(path.sep) ? root : root + path.sep });
	}
	prepared.sort((a, b) => b.root.length - a.root.length);
	const cache = new Map();
	return (target) => {
		if (typeof target !== 'string' || target === '' || !path.isAbsolute(target)) return null;
		const cached = cache.get(target);
		if (cached !== undefined) return cached;
		let ws = null;
		try {
			const abs = path.resolve(target);
			for (const item of prepared) {
				if (abs === item.root || abs.startsWith(item.prefix)) { ws = item.workspace; break; }
			}
		} catch { ws = null; }
		cache.set(target, ws);
		return ws;
	};
}

/**
 * 外来找人：会话注册在别的（顶层/嵌套）工作区，但它的写入或工具 cwd 落在当前工作区。
 * 返回 Map<workspaceId, Set<sessionId>>。这样工作区根部别的会话写出来的文件也能找到主人。
 */
function collectForeignSessions(catalog, workspaces) {
	const out = new Map();
	const homeOf = new Map();
	const workspaceById = new Map();
	for (const workspace of workspaces) {
		workspaceById.set(workspace.id, workspace);
		for (const sessionId of workspace.sessionIds ?? []) homeOf.set(sessionId, workspace.id);
	}
	const deepest = buildWorkspaceMatcher(workspaces);
	for (const [sessionId, summary] of catalog) {
		const homeId = homeOf.get(sessionId) ?? '';
		const touched = new Set();
		for (const item of summary.activity ?? []) {
			const hit = deepest(item?.cwd);
			if (hit) touched.add(hit.id);
		}
		for (const item of summary.rawPaths ?? []) {
			if (typeof item?.value !== 'string' || item.value.trim() === '') continue;
			const baseDir = typeof item.baseDir === 'string' && item.baseDir !== '' ? item.baseDir : '';
			const abs = path.isAbsolute(item.value) ? path.resolve(item.value) : (baseDir ? path.resolve(baseDir, item.value) : '');
			const hit = deepest(abs);
			if (hit) touched.add(hit.id);
		}
		for (const workspaceId of touched) {
			if (workspaceId === homeId) continue;
			const owner = workspaceById.get(workspaceId);
			if (owner && (owner.sessionIds ?? []).includes(sessionId)) continue;
			let set = out.get(workspaceId);
			if (!set) { set = new Set(); out.set(workspaceId, set); }
			set.add(sessionId);
		}
	}
	return out;
}

/** 列出遗留目录里的真实文件（跳过隐藏目录、垃圾文件与受保护的其他工作区根）。 */
async function collectStrayFileEntries(strayDirs, workspacePath, protectedRoots) {
	const files = new Map();
	for (const dir of strayDirs) {
		const stack = [dir.abs];
		while (stack.length > 0) {
			const current = stack.pop();
			let entries = [];
			try { entries = await fsp.readdir(current, { withFileTypes: true }); } catch { continue; }
			for (const entry of entries) {
				const abs = path.join(current, entry.name);
				if ((protectedRoots ?? []).some((root) => abs === root || abs.startsWith(root + path.sep))) continue;
				if (entry.isDirectory()) {
					if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name) || isJunkDir(entry.name) || ARCHIVE_RE.test(entry.name)) continue;
					stack.push(abs);
					continue;
				}
				if (!entry.isFile()) continue;
				const rel = path.relative(workspacePath, abs);
				if (isJunkFile(rel)) continue;
				let stat;
				try { stat = await fsp.stat(abs); } catch { continue; }
				const appearMs = Math.max(Number(stat.mtimeMs || 0), Number(stat.birthtimeMs || 0));
				files.set(rel, { abs, appearMs, top: dir.rel });
			}
		}
	}
	return files;
}

function nearestTimeDistance(sortedTimes, target) {
	if (!Array.isArray(sortedTimes) || sortedTimes.length === 0) return Infinity;
	let lo = 0;
	let hi = sortedTimes.length - 1;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (sortedTimes[mid] < target) lo = mid + 1;
		else hi = mid;
	}
	let distance = Math.abs(sortedTimes[lo] - target);
	if (lo > 0) distance = Math.min(distance, Math.abs(sortedTimes[lo - 1] - target));
	return distance;
}

/**
 * 遗留目录归属：
 *   1) 直接归属：会话日志（含 run_code 嵌套调用、cwd 变更、外来找人）解析出的写入路径命中目录里的文件；
 *   2) 时间归属：文件出现时间（mtime / birthtime 较大者）与该会话在**本工作区**内最近一次工具调用时间相差 ≤10 分钟，
 *      且在所有候选会话里最近——给 shell 间接产出（循环写文件、mv 改名）兜底。
 * 正在运行的会话不参与搬运（直接命中它的文件也不会判给别的会话）。
 * 返回 { dirsBySession: Map<sessionId, Set<rel>>, fileCount, unassigned }。
 */
async function attributeStrayFiles(ctx, workspace, strayDirs, options) {
	const snapshots = options.snapshots ?? new Map();
	const workspaces = Array.isArray(options.allWorkspaces) && options.allWorkspaces.length > 0 ? options.allWorkspaces : [workspace];
	const catalog = options.sessionCatalog instanceof Map ? options.sessionCatalog : new Map();
	const baseProtected = Array.isArray(options.protectedRoots) ? options.protectedRoots : [];
	const deepest = options.workspaceMatcher instanceof Function ? options.workspaceMatcher : buildWorkspaceMatcher(workspaces);
	const nestedRoots = (options.otherWorkspaceRoots ?? []).filter((root) => typeof root === 'string' && root !== '' && path.resolve(root) !== path.resolve(workspace.path) && relativeInside(workspace.path, root) !== undefined);
	const protectedRoots = [...new Set([...baseProtected, ...nestedRoots])];
	const dirsBySession = new Map();
	const addClaim = (sessionId, rel) => {
		let bucket = dirsBySession.get(sessionId);
		if (!bucket) { bucket = new Set(); dirsBySession.set(sessionId, bucket); }
		bucket.add(rel);
	};
	const files = await collectStrayFileEntries(strayDirs, workspace.path, protectedRoots);
	if (files.size === 0) return { dirsBySession, fileCount: 0, unassigned: [] };
	const runningCache = new Map();
	const isRunning = async (sessionId) => {
		if (!runningCache.has(sessionId)) runningCache.set(sessionId, await sessionIsRunning(ctx, sessionId));
		return runningCache.get(sessionId);
	};
	const candidates = [];
	for (const [sessionId, summary] of catalog) {
		if (!snapshots.has(sessionId)) continue;
		const times = [];
		for (const item of summary.activity ?? []) {
			const hit = deepest(item?.cwd);
			if (!hit || hit.id !== workspace.id) continue;
			if (typeof item?.t === 'number' && item.t > 0) times.push(item.t);
		}
		if (times.length === 0) continue;
		times.sort((a, b) => a - b);
		candidates.push({ sessionId, summary, times, running: await isRunning(sessionId) });
	}
	const direct = new Map();
	for (const cand of candidates) {
		const first = Number(cand.summary.firstTime || 0);
		const last = Number(cand.summary.lastTime || 0);
		let owned;
		try {
			owned = await resolveOwnedFiles(cand.summary.rawPaths, workspace.path, {
				sinceMs: first > 0 ? first - 120000 : 0,
				windowEndMs: last > 0 ? last + 120000 : 0,
				protectedRoots
			});
		} catch { continue; }
		for (const rel of owned.files ?? []) {
			if (!files.has(rel)) continue;
			let set = direct.get(rel);
			if (!set) { set = new Set(); direct.set(rel, set); }
			set.add(cand.sessionId);
		}
	}
	// 明确提到过某个遗留目录完整路径的会话（用户说「处理这个目录」/命令 cd 进这个目录/在里面读写）：
	// 该目录就是它的产出目录，整目录文件归它（直接命中别的会话的具体文件仍以直接命中为准）。
	const strayAbsToTop = new Map((strayDirs ?? []).map((dir) => [dir.abs, dir.rel]));
	const mentionOwners = new Map();
	const manifest = options.manifest && typeof options.manifest === 'object' ? options.manifest : { sessions: {} };
	const archiveHasTop = async (sessionId, top) => {
		const folder = manifest.sessions?.[sessionId]?.folder;
		if (typeof folder !== 'string' || folder === '') return false;
		return isDirectory(path.join(workspace.path, folder, top));
	};
	for (const cand of candidates) {
		for (const [abs, count] of (cand.summary.mentions ?? new Map())) {
			const top = strayAbsToTop.get(abs);
			if (!top) continue;
			// 这个会话往归档夹里已经有同名项目目录了：根部同名目录交给「同名目录补收」
			// （有会话时间窗与其它会话文件的保护），不走整目录认领。
			if (await archiveHasTop(cand.sessionId, top)) continue;
			const current = mentionOwners.get(top);
			if (!current || count > current.count) mentionOwners.set(top, { sessionId: cand.sessionId, count, running: cand.running });
		}
	}
	const unassigned = [];
	// 时间归属只给「已有直接命中」的遗留目录兜底：至少一个文件被日志明确写出，说明这个目录
	// 确实是某个会话的产出目录；否则同期新建的无关项目目录（只是 mtime 接近）会被整个吸走。
	const directTops = new Set();
	for (const rel of direct.keys()) {
		const top = rel.split(path.sep)[0];
		if (top) directTops.add(top);
	}
	for (const [rel, info] of files) {
		const owners = direct.get(rel);
		if (owners && owners.size > 0) {
			let ownerRunning = false;
			for (const sessionId of owners) {
				if (await isRunning(sessionId)) { ownerRunning = true; break; }
			}
			// 正在运行的会话正在写的文件保持不动，也不能判给别的会话
			if (!ownerRunning) for (const sessionId of owners) addClaim(sessionId, rel);
			continue;
		}
		const mentionOwner = mentionOwners.get(info.top);
		if (mentionOwner) {
			// 提到目录 ≠ 写了里面每个文件：共享的临时目录（work/_work）前后被多个会话用过。
			// 如果另一个会话在文件落盘前后几秒内正好有工具活动，而提到目录的会话早就离开了，
			// 按时间证据归给真正动手的那个会话。
			let near = null;
			let ownerDist = Infinity;
			for (const cand of candidates) {
				if (Number(cand.summary.firstTime || 0) > 0 && info.appearMs < cand.summary.firstTime + 5) continue;
				const distance = nearestTimeDistance(cand.times, info.appearMs);
				if (cand.sessionId === mentionOwner.sessionId && distance < ownerDist) ownerDist = distance;
				if (!near || distance < near.distance) near = { sessionId: cand.sessionId, distance, running: cand.running };
			}
			if (near && near.distance <= 5000 && ownerDist > 60000 && near.sessionId !== mentionOwner.sessionId) {
				if (near.running) { unassigned.push(rel); continue; }
				addClaim(near.sessionId, rel);
				continue;
			}
			if (mentionOwner.running) { unassigned.push(rel); continue; }
			addClaim(mentionOwner.sessionId, rel);
			continue;
		}
		if (!directTops.has(info.top)) continue;
		let best = null;
		for (const cand of candidates) {
			// 会话开始前就在的文件（预建目录里的原文件、旧输入）不算这个会话的产出。
			// 同一毫秒内创建的也算「之前」：工具调用事件的时间戳先于它写出的文件
			// （mtime 带小数毫秒，可能比整数时间戳晚不到 1ms，留 5ms 余量）。
			if (Number(cand.summary.firstTime || 0) > 0 && info.appearMs < cand.summary.firstTime + 5) continue;
			const distance = nearestTimeDistance(cand.times, info.appearMs);
			if (!(distance <= STRAY_TEMPORAL_WINDOW_MS)) continue;
			if (!best || distance < best.distance) best = { sessionId: cand.sessionId, distance, running: cand.running };
		}
		if (!best || best.running) { unassigned.push(rel); continue; }
		addClaim(best.sessionId, rel);
	}
	return { dirsBySession, fileCount: files.size, unassigned };
}

/** 把没有父会话的子会话按「根祖先」分组：父会话已被清理（清理已归档）时，它的 subagent
 *  子会话会成为孤儿，既不在工作区 registry 里，也没有父会话可折叠，产物会永远留在根部。 */
function buildOrphanGroups(snapshots, registeredIds, workspaces) {
	const parentOf = new Map();
	for (const [id, snapshot] of snapshots) {
		const parent = snapshot?.header?.parentSession;
		if (typeof parent === 'string' && parent !== '') parentOf.set(id, parent);
	}
	const byWorkspace = new Map();
	for (const [id, snapshot] of snapshots) {
		if (registeredIds.has(id)) continue;
		const parent = parentOf.get(id);
		if (!parent) continue;
		let root = parent;
		for (let guard = 0; guard < 32; guard += 1) {
			if (registeredIds.has(root)) break;
			const next = parentOf.get(root);
			if (!next || next === root) break;
			root = next;
		}
		if (registeredIds.has(root)) continue; // 父会话还在：由现有的子会话折叠逻辑负责
		const cwd = String(snapshot?.header?.cwd ?? '');
		let owner = null;
		for (const workspace of workspaces) {
			if (cwd === workspace.path || cwd.startsWith(workspace.path + path.sep)) {
				if (!owner || workspace.path.length > owner.path.length) owner = workspace;
			}
		}
		if (!owner) continue;
		let groups = byWorkspace.get(owner.id);
		if (!groups) { groups = new Map(); byWorkspace.set(owner.id, groups); }
		let group = groups.get(root);
		if (!group) { group = { root, members: [] }; groups.set(root, group); }
		group.members.push(id);
	}
	const out = new Map();
	for (const [workspaceId, groups] of byWorkspace) {
		out.set(workspaceId, [...groups.values()].map((group) => ({
			root: group.root,
			members: group.members.slice().sort((a, b) => (Number(snapshots.get(a)?.header?.createdAt ?? 0) - Number(snapshots.get(b)?.header?.createdAt ?? 0)))
		})));
	}
	return out;
}

/** 归档一组孤儿子会话的产物：合并成员日志的归属结果，整体收进一个归档夹。 */
async function archiveOrphanGroup(ctx, workspace, manifest, options, group, snapshots, foreignRels, taken, protectedRoots) {
	const row = {
		sessionId: group.root,
		workspaceId: workspace.id,
		workspacePath: workspace.path,
		title: '',
		folder: '',
		running: false,
		childSessions: group.members.length,
		childRunning: false,
		orphanSessions: group.members.slice(),
		status: 'skipped',
		reason: '',
		files: [],
		moved: 0,
		skippedFiles: 0,
		error: ''
	};
	for (const sid of group.members) {
		if (await sessionIsRunning(ctx, sid)) {
			row.running = true;
			row.reason = '子会话进行中，关闭后再整理';
			return row;
		}
	}
	const owned = new Set();
	const dirRels = new Set();
	const relSessions = new Map();
	let title = '';
	let maxWindowEndMs = 0;
	for (const sid of group.members) {
		let events;
		try { events = await readSessionEvents(ctx, sid); } catch { continue; }
		const summary = summarizeEvents(events, snapshots.get(sid)?.header?.cwd || workspace.path);
		if (!title && summary.title) title = summary.title;
		const sinceMs = Number(summary.firstTime || snapshots.get(sid)?.header?.createdAt || 0) - 120000;
		const lastMs = Number(summary.lastTime || 0);
		const windowEndMs = lastMs > 0 ? lastMs + 120000 : 0;
		if (windowEndMs > maxWindowEndMs) maxWindowEndMs = windowEndMs;
		const result = await resolveOwnedFiles(summary.rawPaths, workspace.path, { sinceMs: sinceMs > 0 ? sinceMs : 0, windowEndMs, protectedRoots });
		for (const rel of result.files) {
			owned.add(rel);
			const set = relSessions.get(rel) ?? new Set();
			set.add(sid);
			relSessions.set(rel, set);
		}
		for (const rel of result.dirs) dirRels.add(rel);
	}
	row.title = title || '子会话产物';
	// 目录整收：父会话已删除，它和子会话一起写过的项目目录（例如 review/）按目录收干净
	const topDirs = new Set();
	const files = new Set();
	for (const rel of owned) {
		const segments = rel.split(path.sep);
		if (segments.length > 1) topDirs.add(segments[0]);
		else files.add(rel);
	}
	for (const rel of dirRels) {
		const top = rel.split(path.sep)[0];
		if (top) topDirs.add(top);
	}
	for (const top of topDirs) {
		const abs = path.join(workspace.path, top);
		if (!(await isDirectory(abs))) continue;
		const collected = new Set();
		await collectDirFiles(abs, workspace.path, 0, collected, maxWindowEndMs, protectedRoots);
		for (const rel of collected) {
			if (foreignRels.has(rel)) continue;
			if (rel.split(path.sep).some((segment) => isJunkDir(segment))) continue;
			if (insideProtected(path.join(workspace.path, rel), protectedRoots)) continue;
			files.add(rel);
			if (!relSessions.has(rel)) relSessions.set(rel, new Set(group.members));
		}
	}
	const list = [...files];
	if (list.length === 0) {
		row.status = 'empty';
		row.reason = '子会话没有可归档的产物';
		return row;
	}
	const desired = folderNameFor(row.title, group.root);
	row.folder = desired;
	row.files = list;
	if (options.preview) {
		row.status = 'preview';
		row.reason = `${list.length} 个文件待整理（子会话产物，父会话已删除）`;
		return row;
	}
	let folder = desired;
	if (pathExistsSync(path.join(workspace.path, folder))) folder = uniqueDirName(workspace.path, desired, taken);
	taken.add(folder);
	const folderAbs = path.join(workspace.path, folder);
	await fsp.mkdir(folderAbs, { recursive: true });
	const links = [];
	for (const rel of list) {
		const sourceAbs = path.join(workspace.path, rel);
		if (!(await isRealFile(sourceAbs))) { row.skippedFiles += 1; continue; }
		const destAbs = await dedupeDest(path.join(folderAbs, rel));
		try {
			await moveIntoArchive(sourceAbs, destAbs);
			const sources = relSessions.get(rel) ?? new Set(group.members);
			for (const sid of sources) queueRewrite(options, sid, sourceAbs, destAbs);
			for (const sid of group.members) {
				queueRewrite(options, sid, `<${rel}>`, `<${destAbs}>`);
				queueRewrite(options, sid, `](${rel})`, `](${destAbs})`);
				// 子会话日志里常是相对路径（`"file_path":"review/README.md"`）：带上引号替换，
				// 避免落到已改写的绝对路径中间造成二次替换；日志行本身是 JSON，参数串是转义形式
				queueRewrite(options, sid, `"${rel}"`, `"${destAbs}"`);
				queueRewrite(options, sid, `\\"${rel}\\"`, `\\"${destAbs}\\"`);
			}
			links.push({
				link: rel,
				rel: path.relative(folderAbs, destAbs),
				root: workspace.path,
				sessions: [...sources],
				movedAt: Date.now(),
				converted: true,
				archivedAt: destAbs
			});
			row.moved += 1;
			await pruneEmptyDirs(sourceAbs, workspace.path, folderAbs);
		} catch (err) {
			row.skippedFiles += 1;
			row.error = row.error || `移动失败：${rel}（${err?.message ?? err}）`;
		}
	}
	await pruneSessionLeftovers(workspace.path, folderAbs, list);
	await cleanupJunkUnder(folderAbs);
	manifest.sessions[group.root] = {
		title: row.title,
		folder,
		files: [],
		links,
		orphanMembers: group.members.slice(),
		scanVersion: SCAN_VERSION,
		scannedAt: Date.now(),
		filesRoot: workspace.path
	};
	row.folder = folder;
	row.status = row.moved > 0 ? 'done' : 'skipped';
	if (!row.reason) row.reason = row.moved > 0 ? '已归档子会话产物（父会话已删除）' : '没有可移动的文件';
	return row;
}

/**
 * 工作区根部又长出了一份「本会话以前归档过的目录」（例如旧版误搬、自动化还原、或会话重写过）：
 * 归档夹里同名位置的副本内容逐字节相同时，根部这份就是冗余副本，删掉它（归档副本保留）。
 * 只认 entry.ownedDirs 里列出的目录，避免碰同名但属于别的会话的目录。
 */
async function cleanupIdenticalArchivedDirs(workspacePath, folder, ownedDirs, preview) {
	const removed = [];
	const folderAbs = path.join(workspacePath, folder);
	if (!(await isDirectory(folderAbs))) return removed;
	const seenDirs = new Set();
	for (const relDir of new Set(Array.isArray(ownedDirs) ? ownedDirs : [])) {
		if (typeof relDir !== 'string' || relDir === '') continue;
		const parts = relDir.split(path.sep);
		if (parts.some((seg) => seg === '' || seg === '.' || seg === '..')) continue;
		if (parts[0] === folder) continue;
		const rootAbs = path.join(workspacePath, relDir);
		const archAbs = path.join(folderAbs, relDir);
		if (!(await isDirectory(rootAbs)) || !(await isDirectory(archAbs))) continue;
		let seenFiles = 0;
		const stack = [''];
		while (stack.length > 0 && seenFiles < 3000 && removed.length < 3000) {
			const rel = stack.pop();
			const dirAbs = rel ? path.join(rootAbs, rel) : rootAbs;
			let entries = [];
			try { entries = await fsp.readdir(dirAbs, { withFileTypes: true }); } catch { continue; }
			for (const item of entries) {
				const childRel = rel ? path.join(rel, item.name) : item.name;
				if (item.isDirectory()) {
					if (item.name === '.git' || item.name === 'node_modules' || item.name === '.DS_Store') continue;
					const key = path.join(relDir, childRel);
					if (!seenDirs.has(key)) { seenDirs.add(key); stack.push(childRel); }
					continue;
				}
				if (!item.isFile()) continue;
				if (isJunkFile(childRel) || isJunkDir(item.name)) continue;
				seenFiles += 1;
				const sourceAbs = path.join(dirAbs, item.name);
				const destAbs = path.join(archAbs, childRel);
				if (!(await isRealFile(destAbs))) continue;
				try {
					if (!(await filesIdentical(sourceAbs, destAbs))) continue;
					removed.push({ rel: path.join(relDir, childRel), sourceAbs, destAbs });
					if (!preview) await fsp.unlink(sourceAbs);
				} catch { /* 读不到/删不掉：留给下次 */ }
			}
		}
		if (!preview && removed.length > 0) await pruneEmptyDirChain(rootAbs, workspacePath, folderAbs);
	}
	return removed;
}

async function collectWorkspacePlan(ctx, workspace, options) {
	const manifest = options.manifest ?? (await loadManifest(workspace));
	const titles = options.titles ?? (await projectionTitles());
	const snapshots = options.snapshots ?? new Map();
	const dirs = await listArchiveDirs(workspace.path);
	const taken = new Set(dirs);
	// 根目录顶层条目按需缓存：检查「归档后被放回原位的文件」时，绝大多数链接的顶层路径根本不存在，
	// 先看一次顶层列表即可批量跳过，避免每个链接都 stat 一遍（万级链接时能省下近一秒）。
	let topLevelNames = null;
	const linkTopExists = async (rel) => {
		const top = String(rel).split(/[\\/]/)[0];
		if (!top) return false;
		if (!topLevelNames) topLevelNames = new Set(await fsp.readdir(workspace.path).catch(() => []));
		return topLevelNames.has(top);
	};
	const rows = [];
	const sessionIds = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : [];
	// 别的（父/子/兄弟）工作区里的会话只要在本工作区有 cwd/写入，也纳入本工作区的整理范围（外来找人）。
	const foreignIds = [...(options.foreignSessionIds instanceof Set ? options.foreignSessionIds : Array.isArray(options.foreignSessionIds) ? options.foreignSessionIds : [])]
		.filter((sessionId) => typeof sessionId === 'string' && sessionId !== '' && !sessionIds.includes(sessionId) && snapshots.has(sessionId));
	const ordered = [...sessionIds, ...foreignIds].sort((a, b) => {
		const ta = snapshots.get(a)?.header?.createdAt ?? 0;
		const tb = snapshots.get(b)?.header?.createdAt ?? 0;
		return ta - tb;
	});
	const claimedByOther = new Map();
	for (const [sid, entry] of Object.entries(manifest.sessions)) {
		if (entry?.folder) claimedByOther.set(entry.folder, sid);
	}
	const report = typeof options?.onProgress === 'function' ? options.onProgress : () => {};
	const createLinks = options.links === 'symlink';
	if (!options.preview && !createLinks) await convertLegacyLinks(workspace, manifest, options);
	// 遗留项目目录（会话自己 mkdir/写出来、名字不是 `<标题>-<8位ID>`）：按「文件是谁写的」认领到会话，
	// 而不是按目录名在日志里出现几次；认领结果不再长期缓存在清单里（旧 dirClaims 因此作废）。
	const baseProtectedRoots = await ensureProtectedRoots();
	const nestedWorkspaceRoots = (Array.isArray(options.otherWorkspaceRoots) ? options.otherWorkspaceRoots : [])
		.filter((root) => typeof root === 'string' && root !== '' && path.resolve(root) !== path.resolve(workspace.path) && relativeInside(workspace.path, root) !== undefined);
	const planProtectedRoots = [...new Set([...baseProtectedRoots, ...nestedWorkspaceRoots])];
	const dirsBySession = new Map();
	if (!options.preview) manifest.dirClaims = {};
	const strayCandidates = await listStrayProjectDirs(workspace.path, planProtectedRoots);
	// 测试/历史里会话 id 不一定是纯 hex；只要目录名以已知会话的 shortId 结尾，就按归档夹对待。
	const knownShortIds = new Set([...sessionIds, ...foreignIds, ...Object.keys(manifest.sessions), ...(snapshots instanceof Map ? snapshots.keys() : [])].map((sid) => shortId(sid).toLowerCase()));
	const strayDirs = strayCandidates.filter((dir) => {
		const m = ARCHIVE_NAME_RE.exec(dir.rel);
		return !(m && knownShortIds.has(m[2].toLowerCase()));
	});
	if (strayDirs.length > 0) {
		const attribution = await attributeStrayFiles(ctx, workspace, strayDirs, {
			...options,
			manifest,
			snapshots,
			allWorkspaces: Array.isArray(options.allWorkspaces) ? options.allWorkspaces : [workspace],
			protectedRoots: baseProtectedRoots,
			otherWorkspaceRoots: options.otherWorkspaceRoots
		});
		for (const [sessionId, rels] of attribution.dirsBySession) dirsBySession.set(sessionId, rels);
	}
	const eventsCache = new Map();
	const ownSessionIds = new Set(sessionIds);

	for (let si = 0; si < ordered.length; si += 1) {
		const sessionId = ordered[si];
		const foreignSession = !ownSessionIds.has(sessionId);
		report({ sessionIndex: si, sessionTotal: ordered.length, sessionTitle: titles.get(sessionId) || entryTitle(manifest, sessionId) || sessionId });
		const snapshot = snapshots.get(sessionId);
		const running = await sessionIsRunning(ctx, sessionId);
		const childIds = (options.childrenByParent?.get(sessionId) ?? [])
			.filter((childId) => childCwdInside(workspace.path, snapshots.get(childId)));
		let childRunning = false;
		for (const childId of childIds) {
			if (await sessionIsRunning(ctx, childId)) {
				childRunning = true;
				break;
			}
		}
		const hostTitle = titles.get(sessionId) || '';
		const row = {
			sessionId,
			workspaceId: workspace.id,
			workspacePath: workspace.path,
			title: '',
			folder: '',
			previousFolder: '',
			running,
			childSessions: childIds.length,
			childRunning,
			status: 'skipped',
			reason: '',
			files: [],
			moved: 0,
			linked: 0,
			renamed: false,
			skippedFiles: 0,
			error: ''
		};
		// 只推迟正在生成中的会话：此时文件可能还在写，搬走会丢内容。
		// 空闲会话即使标签页还开着也照常整理；整理后重新打开该会话即可刷新卡片路径。
		if (running || childRunning) {
			const liveEntry = manifest.sessions[sessionId] ?? {};
			const liveTitle = titles.get(sessionId) || liveEntry.title || '';
			if (liveTitle) row.title = liveTitle;
			const current = await discoverArchiveDir(workspace.path, sessionId, liveEntry.folder);
			row.folder = current ?? '';
			row.reason = running ? '会话进行中，关闭后再整理' : '子会话进行中，关闭后再整理';
			if (!options.preview && liveTitle) {
				const titleChanged = liveEntry.title !== liveTitle;
				if (titleChanged) liveEntry.title = liveTitle;
				// 宿主投影里的标题是改名来源：只在标题真的变化时记下，等关闭后再改归档夹
				const pendingChanged = titleChanged && hostTitle && liveEntry.pendingTitle !== hostTitle;
				if (pendingChanged) liveEntry.pendingTitle = hostTitle;
				if (titleChanged || pendingChanged) manifest.sessions[sessionId] = liveEntry;
			}
			// 对账结果只排队、不落盘，等会话关闭后统一改写
			if (row.folder && liveEntry.refRepairVersion !== REF_REPAIR_VERSION) {
				manifest.sessions[sessionId] = liveEntry;
				const repair = await repairArchivedReferences(ctx, workspace.path, sessionId, row.folder, liveEntry, { ...options, running: true }, options.otherWorkspaceRoots);
				if (repair.repaired > 0) {
					if (options.preview) row.repairPending = repair.repaired;
					else row.repaired = repair.repaired;
					if (!options.preview) {
						row.reason = running
							? `会话进行中，已排队补写 ${repair.repaired} 条已归档文件路径`
							: `子会话进行中，已排队补写 ${repair.repaired} 条已归档文件路径`;
					}
				}
				if (repair.error && !row.error) row.error = repair.error;
			}
			rows.push(row);
			continue;
		}

		const entry = manifest.sessions[sessionId] ?? {};
		if (!options.preview && Array.isArray(entry.pendingRewrites) && entry.pendingRewrites.length > 0) {
			for (const pair of entry.pendingRewrites) queueRewrite(options, pair.sessionId || sessionId, pair.from, pair.to);
			entry.pendingRewrites = [];
		}
		const revision = String(snapshot?.revision ?? '');
		const filesRoot = typeof entry.filesRoot === 'string' && entry.filesRoot !== '' ? entry.filesRoot : workspace.path;
		let title = hostTitle || entry.title || '';
		let files = Array.isArray(entry.files) ? entry.files.slice() : [];
		let skippedOutside = entry.skippedOutside ?? 0;
		let ownedDirs = Array.isArray(entry.ownedDirs) ? entry.ownedDirs : [];
		const fileSessions = new Map();
		let childDirRels = new Map();
		const knownChildren = Array.isArray(entry.childSessions) ? entry.childSessions : [];
		const childRevisionKey = childIds.map((id) => `${id}:${String(snapshots.get(id)?.revision ?? '')}`).join('|');
		const childrenDirty = childIds.length !== knownChildren.length
			|| childIds.some((id) => !knownChildren.includes(id))
			|| entry.childRevisions !== childRevisionKey;
		// 会话换了工作区（filesRoot 不是本工作区）时必须重新扫描：旧路径的归属已经变了
		const needsScan = !entry.scannedAt || entry.scanVersion !== SCAN_VERSION || entry.revision !== revision || !Array.isArray(entry.files) || filesRoot !== workspace.path || childrenDirty;
		let sessionEvents;
		let scanSinceMs = 0;
		let scanLastMs = 0;
		if (needsScan) {
			let events = eventsCache.get(sessionId);
			try {
				if (!events) events = await readSessionEvents(ctx, sessionId);
			} catch (err) {
				const message = String(err?.message ?? err);
				row.title = title || '未命名会话';
				row.folder = entry.folder ?? '';
				if (message.includes('找不到会话日志')) {
					// 会话日志已经被清理（例如在「清理已归档」里）——不是错误，跳过即可
					row.status = 'skipped';
					row.reason = '会话日志已不存在，跳过';
				} else {
					row.error = `读取会话日志失败：${message}`;
					row.status = 'error';
				}
				rows.push(row);
				continue;
			}
			const summary = summarizeEvents(events, snapshot?.header?.cwd || workspace.path);
			sessionEvents = events;
			if (summary.title) {
				if (entry.pendingTitle) {
					if (summary.title === entry.pendingTitle) {
						// 日志里的标题终于追上了：清掉待改名标记，以日志为准
						delete entry.pendingTitle;
						title = summary.title;
					} else {
						// 推迟改名期间用户又改过标题，日志里的旧标题不能覆盖它
						title = hostTitle || entry.pendingTitle;
					}
				} else {
					title = summary.title;
				}
			}
			// 会话开始时间优先取日志里最早事件的时间（日志文件的 birthtime 会被「改写后 rename」重置，不可靠）
			const sinceMs = Number(summary.firstTime || snapshot?.header?.createdAt || snapshot?.createdAt || 0) - 120000;
			scanSinceMs = sinceMs > 0 ? sinceMs : 0;
			scanLastMs = Number(summary.lastTime || 0);
			const windowEndMs = summary.lastTime > 0 ? summary.lastTime + 120000 : 0;
			const owned = await resolveOwnedFiles(summary.rawPaths, workspace.path, { sinceMs: sinceMs > 0 ? sinceMs : 0, windowEndMs, protectedRoots: planProtectedRoots });
			files = owned.files;
			ownedDirs = Array.isArray(owned.dirs) ? owned.dirs : [];
			skippedOutside = owned.skippedOutside;
			// 兜底：日志里出现过绝对路径、但 shell 解析器认不出写法的根目录产物
			await collectRootReferencedFiles(events, workspace.path, sinceMs > 0 ? sinceMs : 0, files);
			for (const rel of files) fileSessions.set(rel, new Set([sessionId]));
			// 子会话（subagent）不在工作区 registry 里，必须主动把它们的日志一起扫了，
			// 否则它们写出的文件永远留在工作区根部、进不了父会话归档夹。
			const childOwned = await collectChildOwnedFiles(ctx, workspace.path, childIds, snapshots, sinceMs > 0 ? sinceMs : 0, windowEndMs, planProtectedRoots);
			for (const [rel, sources] of childOwned.fileSessions) {
				if (!files.includes(rel)) files.push(rel);
				const merged = fileSessions.get(rel) ?? new Set();
				for (const sid of sources) merged.add(sid);
				fileSessions.set(rel, merged);
			}
			ownedDirs = [...new Set([...ownedDirs, ...childOwned.dirs])];
			skippedOutside += childOwned.skippedOutside;
			childDirRels = childOwned.relsBySession;
			row.childFiles = childOwned.fileSessions.size;
			if (childOwned.errors > 0) row.childErrors = childOwned.errors;
			manifest.sessions[sessionId] = {
				...entry,
				title,
				foreign: foreignSession ? true : undefined,
				revision,
				scanVersion: SCAN_VERSION,
				scannedAt: Date.now(),
				// 记录本次扫描的会话时间窗：以后不重扫时，「同名项目目录补收」只能在这个窗口内认领，
				// 否则清单扫描时间过早会把别的会话后来写进同名目录的文件当遗留物收走。
				scanSinceMs,
				scanLastTimeMs: scanLastMs,
				files,
				ownedDirs,
				filesRoot: workspace.path,
				skippedOutside,
				childSessions: childIds,
				childRevisions: childRevisionKey,
				links: Array.isArray(entry.links) ? entry.links : []
			};
		} else if (!manifest.sessions[sessionId]) {
			manifest.sessions[sessionId] = { ...entry, title, foreign: foreignSession ? true : undefined, revision, scanVersion: SCAN_VERSION, files, filesRoot: workspace.path, childSessions: childIds, childRevisions: childRevisionKey, links: [] };
		} else if ((manifest.sessions[sessionId].foreign === true) !== foreignSession) {
			manifest.sessions[sessionId].foreign = foreignSession ? true : undefined;
		}
		if (!needsScan) {
			scanSinceMs = Number(entry.scanSinceMs || 0);
			scanLastMs = Number(entry.scanLastTimeMs || 0);
		}

		// 遗留项目目录里认领到的文件：并入本会话待整理列表，搬进 `<标题>-<8位ID>` 归档夹后
		// 根部那个不合规的同名目录就会被收干净。
		const strayClaim = dirsBySession.get(sessionId);
		if (strayClaim && strayClaim.size > 0) {
			const strayTopDirs = new Set();
			for (const rel of strayClaim) {
				const top = rel.split(path.sep)[0];
				if (top) strayTopDirs.add(top);
				if (files.includes(rel)) continue;
				files.push(rel);
				fileSessions.set(rel, new Set([sessionId]));
			}
			ownedDirs = [...new Set([...ownedDirs, ...strayTopDirs])];
			row.claimedDirs = strayClaim.size;
		}
		// `.dsh-office.*` 渲染临时目录里的文件不归档（可重新生成的中间产物），
		// 留给后面的 cleanupJunkUnder 直接删掉。
		const junkRels = files.filter((rel) => rel.split(path.sep).some((segment) => isJunkDir(segment)));
		if (junkRels.length > 0) {
			const junkSet = new Set(junkRels);
			files = files.filter((rel) => !junkSet.has(rel));
			for (const rel of junkRels) fileSessions.delete(rel);
			row.skippedJunk = junkRels.length;
		}
		const desired = folderNameFor(title, sessionId);
		let folder = await discoverArchiveDir(workspace.path, sessionId, entry.folder);
		if (folder && folder !== desired) {
			const otherOwner = claimedByOther.get(desired);
			if (otherOwner && otherOwner !== sessionId) {
				row.reason = `目标文件夹已被其他会话占用：${desired}`;
				row.status = 'skipped';
				row.title = title;
				row.folder = folder;
				rows.push(row);
				continue;
			}
			if (pathExistsSync(path.join(workspace.path, desired))) {
				row.reason = `目标文件夹已存在（非本会话）：${desired}`;
				row.status = 'skipped';
				row.title = title;
				row.folder = folder;
				rows.push(row);
				continue;
			}
			if (!options.preview) {
				const links = await renameArchiveDir(workspace.path, folder, desired, manifest.sessions[sessionId]);
				manifest.sessions[sessionId] = { ...(manifest.sessions[sessionId] ?? {}), title, folder: desired, links };
				taken.delete(folder);
				taken.add(desired);
				claimedByOther.delete(folder);
				claimedByOther.set(desired, sessionId);
				queueRewrite(options, sessionId, path.join(workspace.path, folder), path.join(workspace.path, desired));
			}
			row.previousFolder = folder;
			row.renamed = true;
			folder = desired;
		}

		// 同一个会话可能因为旧版本 / 手工改名留下多个归档夹（`名字-id`、`名字__id` 等）：并成一个
		if (folder) {
			const duplicates = (await discoverArchiveDirs(workspace.path, sessionId)).filter((dir) => dir !== folder && dir !== row.previousFolder);
			if (duplicates.length > 0) {
				if (options.preview) {
					row.mergedPending = duplicates.length;
					row.reason = `发现 ${duplicates.length} 个重复归档夹，整理时会合并`;
				} else {
					const merged = await mergeDuplicateArchives(workspace.path, folder, duplicates);
					for (const extra of merged) {
						taken.delete(extra);
						claimedByOther.delete(extra);
						queueRewrite(options, sessionId, path.join(workspace.path, extra), path.join(workspace.path, folder));
					}
					if (merged.length > 0) {
						row.merged = merged.length;
						row.reason = `合并了 ${merged.length} 个重复归档夹`;
					}
				}
			}
		}

		if (folder) {
			// 归档夹里已有同名项目目录，根部却还留着一份：把没进归档夹的文件补收进去。
			// 只补收本会话已经归档过至少一个文件的项目目录，避免吸走其它会话的同名目录。
			const protectedRoots = planProtectedRoots;
			const liveLinks = manifest.sessions[sessionId]?.links ?? entry.links ?? [];
			const ownedRels = [
				...files,
				...liveLinks.map((link) => link?.rel ?? link?.link).filter((rel) => typeof rel === 'string' && rel !== '')
			];
			const foreignRels = new Set();
			for (const [otherId, otherEntry] of Object.entries(manifest.sessions ?? {})) {
				if (otherId === sessionId || !otherEntry) continue;
				for (const rel of otherEntry.files ?? []) if (typeof rel === 'string' && rel !== '') foreignRels.add(rel);
				for (const link of otherEntry.links ?? []) {
					const rel = link?.rel ?? link?.link;
					if (typeof rel === 'string' && rel !== '') foreignRels.add(rel);
				}
			}
			const duplicateRels = [];
			const adopted = await collectProjectDirLeftovers(
				workspace.path,
				path.join(workspace.path, folder),
				scanSinceMs,
				sessionId,
				files,
				fileSessions,
				ownedDirs,
				protectedRoots,
				ownedRels,
				foreignRels,
				{ duplicateRels, windowEndMs: scanLastMs > 0 ? scanLastMs + 120000 : 0 }
			);
			if (duplicateRels.length > 0 && !options.preview) {
				for (const item of duplicateRels) {
					const sourceAbs = path.join(workspace.path, item.rel);
					try {
						if (await filesIdentical(sourceAbs, item.destAbs)) {
							await fsp.unlink(sourceAbs);
							row.cleanedDuplicates = (row.cleanedDuplicates ?? 0) + 1;
							await pruneEmptyDirs(sourceAbs, workspace.path, path.join(workspace.path, folder));
						}
					} catch { /* 删不掉就留给后续人工处理 */ }
				}
			}
			if (adopted > 0) {
				row.adopted = adopted;
				if (options.preview) row.reason = `${files.length} 个文件待整理（含补收同名目录 ${adopted} 个）`;
			}
			// 根部同名目录里与归档副本逐字节相同的冗余文件：预览时报告，正式整理时删除（归档副本保留）。
			const identicalDupes = await cleanupIdenticalArchivedDirs(workspace.path, folder, ownedDirs, options.preview);
			if (identicalDupes.length > 0) {
				if (options.preview) {
					row.duplicatesPending = identicalDupes.length;
					row.reason = `发现 ${identicalDupes.length} 个已归档的重复副本，整理时会清理`;
				} else {
					row.cleanedDuplicates = (row.cleanedDuplicates ?? 0) + identicalDupes.length;
					row.reason = `清理了 ${identicalDupes.length} 个已归档的重复副本`;
				}
			}
			if (!options.preview && manifest.sessions[sessionId]) {
				manifest.sessions[sessionId].files = files;
				manifest.sessions[sessionId].ownedDirs = ownedDirs;
			}
		}

		if (!options.preview && manifest.sessions[sessionId] && manifest.sessions[sessionId].title !== title) {
			manifest.sessions[sessionId] = { ...manifest.sessions[sessionId], title };
		}
		// 旧版本归档留下的「清单没有 links、日志还是旧路径」：补一次对账
		const liveEntry = manifest.sessions[sessionId];
		if (folder && liveEntry && liveEntry.refRepairVersion !== REF_REPAIR_VERSION) {
			const repair = await repairArchivedReferences(ctx, workspace.path, sessionId, folder, liveEntry, options, sessionEvents, options.otherWorkspaceRoots);
			if (repair.repaired > 0) {
				if (options.preview) row.repairPending = repair.repaired;
				else row.repaired = repair.repaired;
			}
			if (repair.error && !row.error) row.error = repair.error;
		}
		row.title = title || '未命名会话';
		// 归档之后又被外部脚本 / 自动化任务「放回」原位置的真实文件：重新归档，
		// 否则工作区里会再长出一份同名文件夹（用户报的「修复自动化任务的同时又创建了新的文件夹」）
		const restoredRels = [];
		const filesSeen = new Set(files);
		for (const link of (manifest.sessions[sessionId]?.links ?? entry.links ?? [])) {
			if (link?.converted !== true) continue;
			if (typeof link.link !== 'string' || link.link === '') continue;
			if (folder && (link.link === folder || link.link.startsWith(folder + path.sep))) continue;
			if (filesSeen.has(link.link)) continue;
			if (!(await linkTopExists(link.link))) continue;
			const abs = path.join(workspace.path, link.link);
			if (await isRealFile(abs)) {
				restoredRels.push(link.link);
				const merged = fileSessions.get(link.link) ?? new Set([sessionId]);
				for (const sid of Array.isArray(link.sessions) ? link.sessions : []) merged.add(sid);
				fileSessions.set(link.link, merged);
			}
		}
		if (restoredRels.length > 0) {
			files = [...files, ...restoredRels];
			row.restored = restoredRels.length;
		}

		row.folder = folder ?? desired;
		row.files = files;

		if (files.length === 0) {
			const folderAbs = folder ? path.join(workspace.path, folder) : '';
			if (!options.preview) {
				const known = manifest.sessions[sessionId] ?? {};
				const rels = [...(known.files ?? []), ...(known.links ?? []).map((link) => link.link)];
				if (folderAbs) {
					await pruneSessionLeftovers(workspace.path, folderAbs, rels);
					await queueDirRewrites(options, sessionId, workspace.path, folderAbs, rels, manifest.sessions[sessionId]);
				}
				// 会话只 mkdir、没写文件时不会生成归档夹；这些空目录也要收掉，否则根部会留下
				// 一个无主文件夹（例如命令失败后残留的 doc_check）。
				let cleanedDirs = 0;
				for (const rel of ownedDirs) {
					const abs = path.join(workspace.path, rel);
					if (!(await isDirectory(abs))) continue;
					await cleanupJunkUnder(abs);
					if (await pathExists(abs)) await pruneEmptyDirChain(abs, workspace.path, folderAbs);
					else await pruneEmptyDirChain(path.dirname(abs), workspace.path, folderAbs);
					if (!(await pathExists(abs))) cleanedDirs += 1;
				}
				if (cleanedDirs > 0) {
					row.cleanedDirs = cleanedDirs;
					row.reason = `清理了 ${cleanedDirs} 个空目录`;
				}
			}
			row.status = (row.duplicatesPending ?? 0) > 0 ? 'preview' : (folder ? 'clean' : 'empty');
			if (!row.reason) row.reason = folder ? '没有待整理文件（归档夹已就绪）' : '该会话没有写入工作区文件';
			rows.push(row);
			continue;
		}

		if (!options.preview) {
			const links = (manifest.sessions[sessionId]?.links ?? []).slice();
			const knownLinks = new Map(links.map((link) => [link.link, link]));
			let targetFolder = folder;
			for (const rel of files) {
				const sourceAbs = path.join(workspace.path, rel);
				const sources = fileSessions.get(rel) ?? new Set([sessionId]);
				if (knownLinks.has(rel)) {
					const known = knownLinks.get(rel);
					for (const sid of Array.isArray(known?.sessions) ? known.sessions : []) sources.add(sid);
					if (known && known.converted === true) {
						// 已归档过；但如果原位置又出现了真实文件（用户恢复/会话重新写出），当作新产出再归档一次
						if (!(await isRealFile(sourceAbs))) continue;
						const stale = links.indexOf(known);
						if (stale >= 0) links.splice(stale, 1);
						knownLinks.delete(rel);
					} else {
						if (targetFolder) {
							const destAbs = path.join(workspace.path, targetFolder, rel);
							try { if (await repairLink(sourceAbs, destAbs)) row.linked += 1; } catch { /* 忽略 */ }
						}
						continue;
					}
				}
				if (!(await isRealFile(sourceAbs))) { row.skippedFiles += 1; continue; }
				if (!targetFolder) {
					targetFolder = uniqueDirName(workspace.path, desired, taken);
					taken.add(targetFolder);
					await fsp.mkdir(path.join(workspace.path, targetFolder), { recursive: true });
					if (!manifest.sessions[sessionId]) manifest.sessions[sessionId] = { title, revision, files, links: [] };
					manifest.sessions[sessionId].folder = targetFolder;
				}
				const plainDestAbs = path.join(workspace.path, targetFolder, rel);
				// 根部这份是「已经被归档过的同一个文件」（例如旧版误搬后又还原、自动化把归档副本拷回原处）：
				// 内容逐字节相同就删掉根部这份，不再另存成 `xxx (2).xlsx` 制造第二份重复。
				if (!createLinks && await isRealFile(plainDestAbs) && await filesIdentical(sourceAbs, plainDestAbs)) {
					try {
						await fsp.unlink(sourceAbs);
						row.cleanedDuplicates = (row.cleanedDuplicates ?? 0) + 1;
						await pruneEmptyDirs(sourceAbs, workspace.path, path.join(workspace.path, targetFolder));
						continue;
					} catch { /* 删除失败则按原逻辑去重归档，绝不丢文件 */ }
				}
				const destAbs = await dedupeDest(plainDestAbs);
				try {
					await moveIntoArchive(sourceAbs, destAbs);
					if (createLinks) {
						await placeLink(sourceAbs, destAbs);
						const linkEntry = {
							link: rel,
							rel: path.relative(path.join(workspace.path, targetFolder), destAbs),
							root: workspace.path,
							sessions: [...sources],
							movedAt: Date.now()
						};
						links.push(linkEntry);
						knownLinks.set(rel, linkEntry);
					} else {
						// 默认模式：工作区不留任何链接，改为把父会话和写出该文件的子会话日志
						// 里的路径都改写到归档位置
						for (const sid of sources) {
							queueRewrite(options, sid, sourceAbs, destAbs);
							// 子会话日志里的相对路径（JSON 参数里的 "review/README.md"）也一并改指归档位置
							queueRewrite(options, sid, `"${rel}"`, `"${destAbs}"`);
							queueRewrite(options, sid, `\\"${rel}\\"`, `\\"${destAbs}\\"`);
						}
						// 相对路径的 UI 链接（<rel> / ](rel)）：host 只认绝对路径，
						// 文件搬走后这些链接会死，一并改指归档绝对路径
						queueRewrite(options, sessionId, `<${rel}>`, `<${destAbs}>`);
						queueRewrite(options, sessionId, `](${rel})`, `](${destAbs})`);
						links.push({
							link: rel,
							rel: path.relative(path.join(workspace.path, targetFolder), destAbs),
							root: workspace.path,
							sessions: [...sources],
							movedAt: Date.now(),
							converted: true,
							archivedAt: destAbs
						});
					}
					row.moved += 1;
					await pruneEmptyDirs(sourceAbs, workspace.path, path.join(workspace.path, targetFolder));
				} catch (err) {
					row.skippedFiles += 1;
					row.error = row.error || `移动失败：${rel}（${err?.message ?? err}）`;
				}
			}
			await pruneSessionLeftovers(workspace.path, targetFolder ? path.join(workspace.path, targetFolder) : '', [...files, ...links.map((link) => link.link)]);
			if (ownedDirs.length > 0) {
				// 会话自己创建的目录：把残留的 .DS_Store / __pycache__ 之类清掉，让目录能收干净
				for (const rel of ownedDirs) {
					const abs = path.join(workspace.path, rel);
					if (await isDirectory(abs)) await cleanupJunkUnder(abs);
				}
				// cleanupJunkUnder 可能才把 .pylib 里的 __pycache__ 清掉；再收一次空目录，避免根部留下空壳
				await pruneSessionLeftovers(workspace.path, targetFolder ? path.join(workspace.path, targetFolder) : '', [...files, ...links.map((link) => link.link)]);
			}
			if (targetFolder) {
				// 归档夹自己也别带 .DS_Store / __pycache__：macOS 与脚本会往里塞垃圾
				const archiveAbs = path.join(workspace.path, targetFolder);
				if (await isDirectory(archiveAbs)) {
					try { await fsp.unlink(path.join(archiveAbs, '.DS_Store')); } catch { /* 没有就算了 */ }
					await cleanupJunkUnder(archiveAbs);
				}
			}
			await queueDirRewrites(options, sessionId, workspace.path, targetFolder ? path.join(workspace.path, targetFolder) : '', [...files, ...links.map((link) => link.link)], manifest.sessions[sessionId]);
			// 子会话日志里对旧目录（例如 `facts/`）的引用也要跟着改到归档夹
			if (!createLinks && targetFolder && childIds.length > 0) {
				const archiveAbs = path.join(workspace.path, targetFolder);
				for (const childId of childIds) {
					const childRels = childDirRels.get(childId) ?? [];
					if (childRels.length === 0) continue;
					await queueDirRewrites(options, childId, workspace.path, archiveAbs, childRels, {});
				}
			}
			manifest.sessions[sessionId].links = links;
			// 已经搬进归档夹的文件不能继续留在清单里：否则下一次预览会把它们当成
			// 「待整理」，再点整理又只能报 skipped，形成永远收不干净的假待办。
			const remainingFiles = [];
			for (const rel of files) {
				if (await isRealFile(path.join(workspace.path, rel))) remainingFiles.push(rel);
			}
			manifest.sessions[sessionId].files = remainingFiles;
			if (targetFolder) {
				manifest.sessions[sessionId].folder = targetFolder;
				row.folder = targetFolder;
			}
			row.status = row.moved > 0 || row.linked > 0 || row.renamed || (row.cleanedDuplicates ?? 0) > 0 ? 'done' : (row.skippedFiles > 0 ? 'skipped' : 'clean');
			if (!row.reason && row.status === 'clean') row.reason = '已整理，无需变更';
			if ((row.cleanedDuplicates ?? 0) > 0 && !row.reason) row.reason = `清理了 ${row.cleanedDuplicates} 个已归档的重复文件`;
		} else {
			if (files.length > 0 || (row.duplicatesPending ?? 0) > 0) {
				row.status = 'preview';
				if (files.length > 0) {
					row.reason = `${files.length} 个文件待整理`
						+ (row.childFiles > 0 ? `（含子会话 ${row.childFiles} 个）` : '');
				}
			} else {
				row.status = 'clean';
				if (!row.reason) row.reason = '已整理，无需变更';
			}
		}
		if (row.error && row.status === 'done') row.status = 'partial';
		rows.push(row);
	}

	const orphanGroups = Array.isArray(options.orphanGroups) ? options.orphanGroups : [];
	if (orphanGroups.length > 0) {
		const protectedRoots = planProtectedRoots;
		const foreignRels = new Set();
		for (const sessionId of workspace.sessionIds) {
			const other = manifest.sessions[sessionId];
			if (!other) continue;
			for (const rel of other.files ?? []) if (typeof rel === 'string' && rel !== '') foreignRels.add(rel);
			for (const link of other.links ?? []) {
				const rel = link?.rel ?? link?.link;
				if (typeof rel === 'string' && rel !== '') foreignRels.add(rel);
			}
		}
		for (const group of orphanGroups) {
			if (!Array.isArray(group?.members) || group.members.length === 0) continue;
			const row = await archiveOrphanGroup(ctx, workspace, manifest, options, group, snapshots, foreignRels, taken, protectedRoots);
			rows.push(row);
		}
	}

	if (!options.preview) {
		manifest.lastRun = {
			at: Date.now(),
			workspaceId: workspace.id,
			rows: rows.map((row) => ({
				sessionId: row.sessionId,
				status: row.status,
				folder: row.folder,
				moved: row.moved
			}))
		};
		await saveManifest(workspace, manifest);
	}

	const rootJunk = await cleanupRootJunk(workspace.path, options);

	return {
		workspace: { workspaceId: workspace.id, title: workspace.title, path: workspace.path },
		rows,
		rootJunk,
		counts: {
			sessions: rows.length,
			done: rows.filter((r) => r.status === 'done').length,
			renamed: rows.filter((r) => r.renamed).length,
			moved: rows.reduce((sum, r) => sum + r.moved, 0),
			skipped: rows.filter((r) => r.status === 'skipped').length,
			running: rows.filter((r) => r.running).length,
			errors: rows.filter((r) => r.status === 'error' || r.status === 'partial').length
		}
	};
}

function pathExistsSync(p) {
	try { fs.lstatSync(p); return true; } catch { return false; }
}

/** 把跨工作区迁移记录挂到对应会话行上（面板显示「已从 X 搬来」）。 */
function annotateMigrations(group, migrations) {
	if (migrations.length === 0) return;
	const bySession = new Map(migrations.map((record) => [record.sessionId, record]));
	for (const row of group.rows) {
		const record = bySession.get(row.sessionId);
		if (!record) continue;
		row.migration = record;
		row.migrated = record.moved === true;
		if (record.moved) {
			row.folder = record.folder || row.folder;
			if (!row.reason) row.reason = `归档夹已从「${record.fromPath}」搬到本工作区`;
		}
		if (record.error && !row.error) row.error = `跨工作区搬迁失败：${record.error}`;
	}
}

/** 收集全部工作区、会话快照，然后逐个工作区处理。 */
async function runTidy(ctx, options) {
	const startedAt = Date.now();
	await ensureProtectedRoots().catch(() => {});
	const registry = peekService(ctx, 'workspaceRegistry');
	const persistence = peekService(ctx, 'sessionPersistence');
	if (typeof registry?.list !== 'function') return fail('no-registry', 'workspaceRegistry 服务不可用');
	if (typeof persistence?.list !== 'function') return fail('no-persistence', 'sessionPersistence 服务不可用');

	const snapshots = new Map();
	for (const snapshot of await persistence.list()) {
		if (snapshot?.header?.id) snapshots.set(snapshot.header.id, snapshot);
	}
	// 子会话（subagent）通常不在工作区 registry 里；即使将来被收录，也不能单独建夹，
	// 必须把它们折叠到根父会话，和父会话的历史文件放进同一个归档夹。
	const childrenByParent = buildChildSessionIndex(snapshots);
	const titles = await projectionTitles();
	const workspaces = [];
	for (const entity of registry.list()) {
		if (!entity?.id) continue;
		const dir = workspacePathOf(registry, entity);
		if (typeof dir !== 'string') continue;
		const sessionIds = Array.isArray(entity.sessionIds) ? entity.sessionIds : [];
		workspaces.push({
			id: entity.id,
			path: dir,
			title: entity.title ?? path.basename(dir),
			sessionIds: sessionIds.filter((sessionId) => !snapshots.get(sessionId)?.header?.parentSession)
		});
	}
	const filter = typeof options?.workspaceId === 'string' && options.workspaceId !== ''
		? workspaces.filter((w) => w.id === options.workspaceId)
		: workspaces;
	const workspacesById = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
	const registeredIds = new Set(workspaces.flatMap((workspace) => workspace.sessionIds));
	const orphanGroupsByWorkspace = buildOrphanGroups(snapshots, registeredIds, workspaces);
	const summaryCache = await loadSummaryCache();
	for (const cachedId of [...summaryCache.entries.keys()]) {
		if (!snapshots.has(cachedId)) { summaryCache.entries.delete(cachedId); summaryCache.dirty = true; }
	}
	// 读一遍所有注册会话的摘要：遗留目录归属（含跨工作区写入）要靠路径、工具活动时间，
	// 以及「会话/用户是否明确提到过这个目录」来判断。
	const watchDirs = [];
	try {
		const baseProtected = await ensureProtectedRoots();
		const allShortIds = new Set([...registeredIds, ...snapshots.keys()].map((sid) => shortId(sid).toLowerCase()));
		const allPaths = workspaces.map((item) => item.path);
		for (const workspace of workspaces) {
			const nested = allPaths.filter((root) => root !== workspace.path && relativeInside(workspace.path, root) !== undefined);
			const protectedForList = [...new Set([...baseProtected, ...nested])];
			for (const dir of await listStrayProjectDirs(workspace.path, protectedForList)) {
				const m = ARCHIVE_NAME_RE.exec(dir.rel);
				if (m && allShortIds.has(m[2].toLowerCase())) continue;
				watchDirs.push(dir.abs);
			}
		}
	} catch { /* 扫描失败时退化为只靠直接命中与时间归属 */ }
	const sessionCatalog = await buildSessionCatalog(ctx, snapshots, registeredIds, watchDirs, summaryCache, { skipRunning: watchDirs.length === 0 });
	const foreignSessionsByWorkspace = collectForeignSessions(sessionCatalog, workspaces);
	const preview = options?.preview === true;
	const manifests = await loadAllManifests();
	const touched = new Set(filter.map((workspace) => workspace.id));
	const rewrites = new Map();

	const results = [];
	const allWorkspaceRoots = [...workspacesById.values()].map((item) => item.path).filter((value, index, all) => value && all.indexOf(value) === index);
	const report = typeof options?.onProgress === 'function' ? options.onProgress : () => {};
	let movedTotal = 0;
	let renamedTotal = 0;
	let migratedTotal = 0;
	report({ active: true, workspaceTotal: filter.length, workspaceIndex: 0, sessionIndex: 0, sessionTotal: 0, moved: 0, renamed: 0, migrated: 0, message: `准备整理 ${filter.length} 个工作区` });
	for (let wi = 0; wi < filter.length; wi += 1) {
		const workspace = filter[wi];
		report({ workspaceIndex: wi, workspaceTitle: workspace.title, sessionIndex: 0, sessionTotal: workspace.sessionIds.length, message: `${workspace.title} · ${workspace.sessionIds.length} 个会话` });
		if (!(await isDirectory(workspace.path))) {
			results.push({
				workspace: { workspaceId: workspace.id, title: workspace.title, path: workspace.path },
				rows: [],
				migrations: [],
				counts: { sessions: 0, done: 0, renamed: 0, migrated: 0, moved: 0, skipped: 0, running: 0, errors: 0 },
				error: '工作区目录不存在'
			});
			continue;
		}
		const manifest = ensureManifest(manifests, workspace);
		// 会话被 workspace mover 移到本工作区时，归档夹、改名、链接改指都在这里一次做完
		const migrations = [];
		for (const sessionId of workspace.sessionIds) {
			try {
				const record = await migrateSessionArchive(sessionId, workspace, manifests, workspacesById, { preview, rewrites, links: options?.links });
				if (!record) continue;
				migrations.push(record);
				touched.add(record.fromWorkspaceId);
				touched.add(record.toWorkspaceId);
			} catch (err) {
				migrations.push({
					sessionId,
					toWorkspaceId: workspace.id,
					toPath: workspace.path,
					moved: false,
					pending: false,
					links: 0,
					error: String(err?.message ?? err)
				});
			}
		}
		try {
			const group = await collectWorkspacePlan(ctx, workspace, {
				...options,
				snapshots,
				childrenByParent,
				titles,
				manifest,
				rewrites,
				otherWorkspaceRoots: allWorkspaceRoots,
				allWorkspaces: workspaces,
				sessionCatalog,
				summaryCache,
				foreignSessionIds: foreignSessionsByWorkspace.get(workspace.id) ?? new Set(),
				orphanGroups: orphanGroupsByWorkspace.get(workspace.id) ?? []
			});
			group.migrations = migrations;
			group.counts.migrated = migrations.filter((record) => record.moved || record.pending).length;
			annotateMigrations(group, migrations);
			results.push(group);
		} catch (err) {
			results.push({
				workspace: { workspaceId: workspace.id, title: workspace.title, path: workspace.path },
				rows: [],
				migrations,
				counts: { sessions: 0, done: 0, renamed: 0, migrated: 0, moved: 0, skipped: 0, running: 0, errors: 1 },
				error: String(err?.message ?? err)
			});
		}
		const finished = results[results.length - 1];
		movedTotal += finished?.counts?.moved ?? 0;
		renamedTotal += finished?.counts?.renamed ?? 0;
		migratedTotal += finished?.counts?.migrated ?? 0;
		report({ workspaceIndex: wi + 1, moved: movedTotal, renamed: renamedTotal, migrated: migratedTotal });
	}

	let rewrittenTotal = 0;
	if (!preview && rewrites.size > 0) {
		report({ message: `整理完成，正在把 ${rewrites.size} 个会话里的文件路径改写到归档位置…` });
		for (const [sessionId, pairs] of rewrites) {
			try {
				const result = await rewriteSessionPaths(sessionId, pairs);
				rewrittenTotal += result.changed;
			} catch { /* 单个会话改写失败不影响整理结果 */ }
		}
		report({ rewritten: rewrittenTotal });
	}

	if (!preview) {
		for (const workspaceId of touched) {
			const manifest = manifests.get(workspaceId);
			if (!manifest) continue;
			const workspace = workspacesById.get(workspaceId) ?? {
				id: workspaceId,
				path: manifest.workspace?.path ?? '',
				title: manifest.workspace?.title ?? ''
			};
			try {
				await saveManifest(workspace, manifest);
			} catch { /* 单个清单写失败不阻塞整体 */ }
		}
	}

	await saveSummaryCache(summaryCache);

	const totals = results.reduce((acc, item) => {
		for (const [key, value] of Object.entries(item.counts)) acc[key] = (acc[key] ?? 0) + value;
		return acc;
	}, {});
	totals.rewritten = rewrittenTotal;
	totals.rootJunk = results.reduce((sum, item) => sum + (item.rootJunk?.length ?? 0), 0);
	return ok({
		mode: options?.preview ? 'preview' : 'apply',
		startedAt,
		durationMs: Date.now() - startedAt,
		pluginVersion: PLUGIN_VERSION,
		workspaces: results,
		totals
	});
}

/** 单个会话标题变了：只改这一个归档夹（事件驱动，不扫日志）。 */
async function renameSessionArchive(ctx, sessionId, nextTitle) {
	const registry = peekService(ctx, 'workspaceRegistry');
	if (typeof registry?.list !== 'function') return false;
	for (const entity of registry.list()) {
		const ids = Array.isArray(entity.sessionIds) ? entity.sessionIds : [];
		if (!ids.includes(sessionId)) continue;
		const dir = workspacePathOf(registry, entity);
		if (typeof dir !== 'string') continue;
		const workspace = { id: entity.id, path: dir, title: entity.title ?? path.basename(dir) };
		if (!(await isDirectory(workspace.path))) return false;
		const manifest = await loadManifest(workspace);
		const entry = manifest.sessions[sessionId] ?? {};
		const folder = await discoverArchiveDir(workspace.path, sessionId, entry.folder);
		const desired = folderNameFor(nextTitle, sessionId);
		entry.title = nextTitle;
		manifest.sessions[sessionId] = entry;
		if (!folder || folder === desired) {
			await saveManifest(workspace, manifest);
			return false;
		}
		if (pathExistsSync(path.join(workspace.path, desired))) {
			await saveManifest(workspace, manifest);
			return false;
		}
		// 会话正在生成时不要改名：此时文件可能还在写，改名会打断输出。
		// 只记下新标题，等它跑完后的下一次整理再改名。
		const running = await sessionIsRunning(ctx, sessionId);
		if (running) {
			// 记录待改名标题：日志里的旧标题不能把它冲掉
			entry.pendingTitle = nextTitle;
			await saveManifest(workspace, manifest);
			return false;
		}
		const fromAbs = path.join(workspace.path, folder);
		const toAbs = path.join(workspace.path, desired);
		entry.links = await renameArchiveDir(workspace.path, folder, desired, entry);
		entry.folder = desired;
		try { await rewriteSessionPaths(sessionId, [{ from: fromAbs, to: toAbs }]); } catch { /* 改写失败不影响改名 */ }
		await saveManifest(workspace, manifest);
		return true;
	}
	return false;
}
//#endregion

//#region agent 工具
function approvalService(ctx) {
	const fromGet = peekService(ctx, 'approval');
	if (typeof fromGet?.request === 'function') return fromGet;
	return undefined;
}

async function approveOrThrow(ctx, exec, toolName, reason) {
	const approval = approvalService(ctx);
	if (!exec?.agent || !approval) throw new Error(`${toolName} 无法发起审批（agent 或 approval 服务不可用）`);
	const outcome = await approval.request({ agent: exec.agent, toolName, callId: exec.callId, reason, signal: exec.signal });
	if (outcome !== 'allowed-once') throw new Error(`用户未批准 ${toolName}（outcome: ${outcome ?? 'unavailable'}）`);
}

const JSON_TEXT = (args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }];

function createAgentTools(ctx) {
	return [{
		name: 'workspace_session_tidy',
		description: PLUGIN_VERSION + ' 把各工作区里「由某个会话写出的临时/输出文件」整理进 `<工作区>/<会话名>-<8位会话ID>/`。归属只按该会话及其子会话日志中的写文件类工具调用（write/edit/present/office/univer 等）判定，归属不明的文件不动；进行中的会话跳过；文件是真实移动（工作区里不留任何符号链接）；会话日志里的旧路径会被自动改写到归档位置（改写前自动备份到 `~/.dsh/.tidy-backup/`），所以在会话里点开文件仍然指向正确位置。mode=preview 只预览不落盘；mode=apply 会真的移动文件（工作区全部位于免审批根目录 ' + TRUSTED_ROOTS.join('、') + ' 内时不需要审批，其它路径仍需审批）；mode=archived 列出已归档会话及其磁盘占用；mode=purge-archived（需 confirm=true）删除已归档会话的日志与投影缓存；mode=repair 修复会话元数据（给缺标题投影缓存的顶层会话补标题；把 cwd 与唯一工作区精确匹配但未记账的顶层会话挂回工作区；不改日志、不搬文件，默认 dryRun=true 只读预览，dryRun=false 才落盘）。',
		parameters: {
			type: 'object',
			properties: {
				mode: { type: 'string', enum: ['preview', 'apply', 'archived', 'purge-archived', 'repair'], description: 'preview 只读预览；apply 实际整理（免审批根目录内无需审批）；archived 列出已归档会话；purge-archived 删除已归档会话日志与投影缓存（需 confirm: true）；repair 修复缺失标题投影缓存与未挂载会话归属（不改日志不搬文件，默认 dryRun=true，dryRun=false 才写入）' },
				dryRun: { type: 'boolean', description: '仅 mode=repair：true 只预览不写入（默认），false 才实际修复' },
				workspaceId: { type: 'string', description: '可选：只处理这一个工作区（来自 tidy 结果的 workspaceId）' },
				confirm: { type: 'boolean', description: 'mode=purge-archived 时必须为 true，否则拒绝执行' },
				sessionIds: { type: 'array', items: { type: 'string' }, description: '可选：只清理这些会话（配合 mode=purge-archived 可用于清理「记账还在、日志已丢」的幽灵会话）' }
			},
			required: ['mode'],
			additionalProperties: false
		},
		output: { schema: { type: 'object' }, render: JSON_TEXT },
		timeoutMs: 180000,
		async execute(args, exec) {
			const requested = args?.mode;
			if (requested === 'repair') {
				return await repairSessionMetadata(ctx, { dryRun: args?.dryRun !== false });
			}
			if (requested === 'archived') {
				const listing = await collectArchivedSessions(ctx);
				return { ...listing, approval: 'not-needed' };
			}
			if (requested === 'purge-archived') {
				if (args?.confirm !== true) throw new Error('[confirm-required] 清理已归档会话需要传 confirm: true');
				const gate = tidyTrust(ctx, args?.workspaceId);
				const explicitIds = Array.isArray(args?.sessionIds) ? args.sessionIds.map(String) : [];
				const listing = await collectArchivedSessions(ctx, explicitIds);
				if (listing.totals.count === 0) return { deleted: [], remains: [], freedBytes: 0, remaining: 0, approval: 'not-needed' };
				let approval = 'skipped-trusted-root';
				if (!gate.trusted) {
					await approveOrThrow(ctx, exec, 'workspace_session_tidy', `将删除 ${listing.totals.count} 个已归档会话的日志与投影缓存（不可恢复）。`);
					approval = 'approved';
				}
				const purged = await purgeArchivedSessions(ctx, { sessionIds: explicitIds });
				return { ...purged, approval };
			}
			const mode = requested === 'apply' ? 'apply' : 'preview';
			let approval = mode === 'apply' ? 'approved' : 'not-needed';
			if (mode === 'apply') {
				const gate = tidyTrust(ctx, args?.workspaceId);
				if (gate.trusted) {
					approval = 'skipped-trusted-root';
				} else {
					await approveOrThrow(ctx, exec, 'workspace_session_tidy', '将在各工作区把会话写出的文件移入「会话名-8位ID」归档文件夹，并把会话日志里的路径改写到归档位置（工作区不留符号链接，日志会先备份）。');
				}
			}
			const res = await runTidy(ctx, { preview: mode === 'preview', workspaceId: args?.workspaceId });
			if (!res.ok) throw new Error(`[${res.error.code}] ${res.error.message}`);
			const value = res.value;
			return value && typeof value === 'object' && !Array.isArray(value) ? { ...value, approval } : value;
		}
	}];
}

function mountAgentTools(ctx, logger) {
	const register = (toolsCtx) => {
		if (typeof toolsCtx?.tools?.register !== 'function') return;
		for (const tool of createAgentTools(ctx)) {
			try { toolsCtx.tools.register(tool); } catch (err) { logger.warn(`工具注册失败 ${tool.name}: ${err?.message ?? err}`); }
		}
	};
	if (typeof ctx.inject === 'function') ctx.inject(['tools'], register);
	else register(ctx);
}
//#endregion

//#region RPC + 生命周期
//#region 已归档会话清理

function trashDir() {
	return path.join(homeDir(), '.tidy-trash');
}

async function movePath(from, to) {
	await fsp.mkdir(path.dirname(to), { recursive: true });
	try {
		await fsp.rename(from, to);
	} catch (err) {
		if (err?.code !== 'EXDEV') throw err;
		await fsp.cp(from, to, { recursive: true, force: true, errorOnExist: false });
		await fsp.rm(from, { recursive: true, force: true });
	}
}

function sessionsRoot() {
	return path.join(homeDir(), 'sessions');
}

function projcacheFile(sessionId) {
	return path.join(homeDir(), 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
}

//#region 会话元数据修复（标题投影缓存 / 未挂载会话归属）
function nonEmptyTitle(value) {
	return typeof value === 'string' && value.trim() !== '';
}

/** 顶层普通会话目录（session-*）；子会话目录名是裸 UUID，不在此列。 */
async function listTopLevelSessionIds() {
	const root = sessionsRoot();
	let groups = [];
	try { groups = await fsp.readdir(root, { withFileTypes: true }); } catch { return []; }
	const ids = new Set();
	for (const group of groups) {
		if (!group.isDirectory()) continue;
		let entries = [];
		try { entries = await fsp.readdir(path.join(root, group.name), { withFileTypes: true }); } catch { continue; }
		for (const entry of entries) {
			if (!entry.isDirectory() || !entry.name.startsWith('session-')) continue;
			const dir = path.join(root, group.name, entry.name);
			let files = [];
			try { files = await fsp.readdir(dir); } catch { continue; }
			if (files.some((name) => /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(name))) ids.add(entry.name);
		}
	}
	return [...ids].sort();
}

function isSubagentHeader(header) {
	return Boolean(header?.parentSession) || header?.origin === 'subagent' || (Number.isInteger(header?.delegationDepth) && header.delegationDepth > 0);
}

/** 已存在的真实目录的规范路径；不存在/不是目录返回 undefined，避免把孤儿会话胡乱挂载。 */
async function existingRealDirectory(target) {
	if (typeof target !== 'string' || target === '') return undefined;
	try {
		const st = await fsp.stat(target);
		if (!st.isDirectory()) return undefined;
		return await fsp.realpath(target);
	} catch {
		return undefined;
	}
}

/**
 * 顶层普通会话若缺少标题投影缓存（冷列表直接显示「未命名」），从日志里最后一个
 * session/title 事件补一条最小 title 行。只经运行中 sessionProjectionCache.table
 * 写入（同步更新内存态并落盘）；日志本身一字不改；已有非空标题者绝不覆盖。
 */
async function repairSessionTitles(ctx, dryRun) {
	const cache = peekService(ctx, 'sessionProjectionCache');
	const table = cache?.table;
	const result = { available: typeof table?.get === 'function' && typeof table?.put === 'function', planned: [], repaired: [], failed: [], skipped: [] };
	if (!result.available) return result;
	for (const sessionId of await listTopLevelSessionIds()) {
		let record;
		try { record = table.get(sessionId); } catch { /* 视为无缓存 */ }
		if (nonEmptyTitle(record?.rows?.title?.val)) continue;
		let events;
		try { events = await readSessionEventsFromDisk(sessionId); } catch (err) {
			result.failed.push({ sessionId, error: `读取日志失败：${err?.message ?? err}` });
			continue;
		}
		const header = events[0];
		if (!header || header.type !== 'session' || header.id !== sessionId || header.version !== 4 || header.isSeeded === true || isSubagentHeader(header)) continue;
		let titleEvent;
		for (const event of events) {
			if (event?.type === 'session/title' && nonEmptyTitle(event?.data?.title)) titleEvent = event;
		}
		if (!titleEvent) continue;
		if (!Number.isInteger(titleEvent.seq) || titleEvent.seq < 0) {
			result.skipped.push({ sessionId, reason: 'invalid-title-seq' });
			continue;
		}
		const title = titleEvent.data.title;
		const identity = {
			formatVersion: 4,
			createdAt: header.createdAt,
			...(typeof header.cwd === 'string' ? { cwd: header.cwd } : {}),
			isSeeded: false,
			inheritedEventCount: 0
		};
		const sameLifecycle = Boolean(record?.identity && record?.rows && typeof record.rows === 'object'
			&& record.identity.formatVersion === 4 && record.identity.createdAt === header.createdAt
			&& record.identity.cwd === header.cwd && record.identity.isSeeded === false);
		const next = sameLifecycle
			? { identity: record.identity, rows: { ...record.rows, title: { ver: 1, seq: titleEvent.seq, val: title } } }
			: { identity, rows: { title: { ver: 1, seq: titleEvent.seq, val: title } } };
		const item = { sessionId, title };
		result.planned.push(item);
		if (dryRun) continue;
		try {
			await table.put(sessionId, next);
			if (table.get(sessionId)?.rows?.title?.val !== title) throw new Error('标题投影写入后未生效');
			result.repaired.push(item);
		} catch (err) {
			result.failed.push({ sessionId, error: String(err?.message ?? err) });
		}
	}
	return result;
}

/**
 * 未挂载的顶层普通会话若 header.cwd 与唯一一个工作区目录精确一致，调用官方
 * entity.attachSession 恢复记账（只改注册表 sessionIds，不搬日志、不改 workspace.json）。
 * 子会话、已归档、运行中、目录不存在或匹配不唯一的会话一律不挂载。
 */
async function repairWorkspaceMembership(ctx, dryRun) {
	const registry = peekService(ctx, 'workspaceRegistry');
	const persistence = peekService(ctx, 'sessionPersistence');
	const result = { available: true, planned: [], attached: [], failed: [], skipped: [] };
	if (!registry || typeof registry.list !== 'function' || !persistence || typeof persistence.list !== 'function') {
		return { ...result, available: false, error: 'workspaceRegistry 或 sessionPersistence 服务不可用' };
	}
	let headers = [];
	try { headers = await listPersistenceHeaders(persistence); } catch (err) {
		return { ...result, available: false, error: `读取会话头失败：${err?.message ?? err}` };
	}
	const entities = registry.list() ?? [];
	const directoryOwners = new Map();
	const owned = new Set();
	for (const entity of entities) {
		const dir = workspacePathOf(registry, entity);
		const key = await existingRealDirectory(dir);
		if (key) {
			const list = directoryOwners.get(key) ?? [];
			list.push({ entity, path: dir });
			directoryOwners.set(key, list);
		}
		for (const id of rawRecordSessionIds(entity)) owned.add(id);
	}
	let archived = new Set();
	try { archived = new Set([...(registry.archivedSessionIds ?? [])].map(String)); } catch { /* ignore */ }
	for (const header of headers) {
		const id = String(header?.id ?? '');
		if (!id || !id.startsWith('session-') || owned.has(id) || archived.has(id) || isSubagentHeader(header)) continue;
		const key = await existingRealDirectory(header.cwd);
		const matches = key ? directoryOwners.get(key) ?? [] : [];
		if (matches.length === 0) {
			if (!key) result.skipped.push({ sessionId: id, reason: 'cwd-missing' });
			continue;
		}
		if (matches.length > 1) {
			result.skipped.push({ sessionId: id, reason: 'ambiguous-workspace' });
			continue;
		}
		const target = matches[0];
		if (peekService(ctx, 'agents')?.get?.(id)?.status === 'running') {
			result.skipped.push({ sessionId: id, reason: 'running' });
			continue;
		}
		const plan = { sessionId: id, workspaceId: target.entity.id, title: target.entity.title, path: target.path };
		result.planned.push(plan);
		if (dryRun) continue;
		try {
			if (typeof target.entity.attachSession !== 'function') throw new Error('attachSession unavailable');
			await target.entity.attachSession(id);
			if (!rawRecordSessionIds(target.entity).includes(id)) throw new Error('attachSession 未写入会话记账');
			owned.add(id);
			result.attached.push(plan);
		} catch (err) {
			result.failed.push({ sessionId: id, error: String(err?.message ?? err) });
		}
	}
	return result;
}

async function repairSessionMetadata(ctx, options = {}) {
	const dryRun = options.dryRun !== false;
	const titles = await repairSessionTitles(ctx, dryRun);
	const membership = await repairWorkspaceMembership(ctx, dryRun);
	return {
		dryRun,
		pluginVersion: PLUGIN_VERSION,
		titles,
		membership,
		summary: {
			titleRepaired: titles.repaired.length,
			titlePlanned: titles.planned.length,
			titleFailed: titles.failed.length,
			membershipAttached: membership.attached.length,
			membershipPlanned: membership.planned.length,
			membershipFailed: membership.failed.length
		}
	};
}
//#endregion

/** 工作区注册表里当前被标记为「已归档」的会话 id。 */
function archivedSessionIds(ctx) {
	const registry = peekService(ctx, 'workspaceRegistry');
	let ids;
	try { ids = registry?.archivedSessionIds; } catch { return []; }
	if (!ids) return [];
	try { return [...ids].map(String); } catch { return []; }
}

async function dirBytes(dir) {
	let total = 0;
	const stack = [dir];
	while (stack.length > 0) {
		const current = stack.pop();
		let entries = [];
		try { entries = await fsp.readdir(current, { withFileTypes: true }); } catch { continue; }
		for (const entry of entries) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) {
				stack.push(full);
				continue;
			}
			try { total += (await fsp.lstat(full)).size; } catch { /* 忽略单个文件 */ }
		}
	}
	return total;
}

/** 会话日志目录形如 `$DSH_HOME/sessions/<projectKey>/<sessionId>/`，按 id 全盘定位。 */
async function locateSessionDirs(sessionId) {
	const out = [];
	let groups = [];
	try { groups = await fsp.readdir(sessionsRoot(), { withFileTypes: true }); } catch { return out; }
	for (const group of groups) {
		if (!group.isDirectory()) continue;
		const candidate = path.join(sessionsRoot(), group.name, sessionId);
		if (await pathExists(candidate)) out.push(candidate);
	}
	return out;
}

/** 各工作区根目录（来自 registry）。 */
async function listWorkspaceRoots(registry) {
	const out = [];
	let entities = [];
	try { entities = registry?.list?.() ?? []; } catch { entities = []; }
	for (const entity of entities) {
		const dir = workspacePathOf(registry, entity) ?? '';
		if (dir !== '') out.push({ id: entity?.id ?? '', path: dir });
	}
	return out;
}

/** 定位会话在各工作区里的归档夹 `<会话名>-<8位ID>`。 */
async function locateSessionArchives(registry, sessionId) {
	const out = [];
	for (const workspace of await listWorkspaceRoots(registry)) {
		let names = [];
		try { names = await fsp.readdir(workspace.path); } catch { continue; }
		for (const name of names) {
			const parsedArchive = ARCHIVE_NAME_RE.exec(name);
			if (!parsedArchive || parsedArchive[2].toLowerCase() !== shortId(sessionId)) continue;
			const dir = path.join(workspace.path, name);
			let stat = null;
			try { stat = await fsp.lstat(dir); } catch { stat = null; }
			if (stat === null || !stat.isDirectory()) continue;
			out.push({ workspacePath: workspace.path, dir, name });
		}
	}
	return out;
}

/** 从清单里删掉某个会话的记账（被删的会话不该再留在清单里）。 */
async function forgetSessionsInManifests(sessionIds) {
	const wanted = new Set(sessionIds.map(String));
	let touched = 0;
	let files = [];
	try { files = await fsp.readdir(manifestDir()); } catch { return touched; }
	for (const file of files) {
		if (!file.endsWith('.json')) continue;
		const full = path.join(manifestDir(), file);
		let manifest = null;
		try { manifest = JSON.parse(await fsp.readFile(full, 'utf8')); } catch { continue; }
		if (!manifest || typeof manifest.sessions !== 'object' || manifest.sessions === null) continue;
		let changed = false;
		for (const id of wanted) {
			if (id in manifest.sessions) { delete manifest.sessions[id]; changed = true; }
		}
		if (!changed) continue;
		try { await fsp.writeFile(full, JSON.stringify(manifest, null, '\t')); touched += 1; } catch { /* 写入失败不影响删除 */ }
	}
	return touched;
}

/** 列出所有已归档会话：标题、所属工作区、磁盘占用。 */
async function collectArchivedSessions(ctx, extraIds = []) {
	const registry = peekService(ctx, 'workspaceRegistry');
	const titles = await projectionTitles();
	const archived = new Set(archivedSessionIds(ctx));
	const wanted = new Set(archived);
	for (const id of extraIds) { const text = String(id ?? ''); if (text !== '') wanted.add(text); }
	const sessions = [];
	for (const sessionId of wanted) {
		const dirs = await locateSessionDirs(sessionId);
		const cache = projcacheFile(sessionId);
		const hasCache = await pathExists(cache);
		let bytes = hasCache ? (await fsp.lstat(cache)).size : 0;
		for (const dir of dirs) bytes += await dirBytes(dir);
		let owner;
		try {
			for (const entity of registry?.list?.() ?? []) {
				if (Array.isArray(entity?.sessionIds) && entity.sessionIds.includes(sessionId)) {
					owner = entity;
					break;
				}
			}
		} catch { owner = undefined; }
		const archives = await locateSessionArchives(registry, sessionId);
		for (const archive of archives) bytes += await dirBytes(archive.dir);
		sessions.push({
			sessionId,
			archives: archives.map((item) => item.dir),
			archived: archived.has(sessionId),
			ghost: dirs.length === 0 && !hasCache,
			title: titles.get(sessionId) || '(无标题)',
			workspaceId: owner?.id ?? '',
			workspaceTitle: owner?.title ?? '',
			workspacePath: workspacePathOf(registry, owner) ?? '',
			dirs,
			cacheFile: hasCache ? cache : '',
			bytes
		});
	}
	sessions.sort((a, b) => b.bytes - a.bytes);
	return {
		sessions,
		totals: { count: sessions.length, bytes: sessions.reduce((sum, item) => sum + item.bytes, 0) }
	};
}

/** 把会话从所有工作区的记账里摘掉；不摘干净的话，删完文件它会以「未归档」身份回到侧边栏。 */
async function detachSessionFromWorkspaces(registry, sessionId) {
	let detached = 0;
	let entities = [];
	try { entities = registry?.list?.() ?? []; } catch { entities = []; }
	for (const entity of entities) {
		let ids = [];
		try { ids = Array.isArray(entity?.sessionIds) ? entity.sessionIds : []; } catch { ids = []; }
		if (!ids.includes(sessionId)) continue;
		try {
			if (typeof entity.detachSession === 'function') {
				await entity.detachSession(sessionId);
				detached += 1;
				continue;
			}
		} catch { /* 落到下面的兜底 */ }
		try {
			if (typeof registry?.detachSession === 'function') {
				await registry.detachSession(entity?.id, sessionId);
				detached += 1;
			}
		} catch { /* 单个工作区失败继续 */ }
	}
	return detached;
}

/** 真删：会话日志目录 + 投影缓存，并把 id 从归档集合里摘掉。 */
async function purgeArchivedSessions(ctx, payload) {
	const registry = peekService(ctx, 'workspaceRegistry');
	const agents = peekService(ctx, 'agents');
	const explicit = Array.isArray(payload?.sessionIds) ? payload.sessionIds : [];
	const snapshot = await collectArchivedSessions(ctx, explicit);
	const wanted = explicit.length > 0
		? new Set(payload.sessionIds.map(String))
		: null;
	const deleted = [];
	const remains = [];
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	let freedBytes = 0;
	const report = typeof payload?.onProgress === 'function' ? payload.onProgress : () => {};
	let index = 0;
	for (const target of snapshot.sessions) {
		if (wanted && !wanted.has(target.sessionId)) continue;
		report({ active: true, phase: 'purge', index, total: snapshot.sessions.length, sessionTitle: target.title, freedBytes, message: `清理 ${target.title}` });
		index += 1;
		let running = false;
		try { running = agents?.get?.(target.sessionId)?.status === 'running'; } catch { running = false; }
		if (running) {
			remains.push({ sessionId: target.sessionId, title: target.title, reason: '会话仍在运行' });
			continue;
		}
		let bytes = 0;
		try {
			// 先摘记账：只删文件而留着记账，会话会立刻以「未归档」身份重新出现（历史 bug）
			const detached = await detachSessionFromWorkspaces(registry, target.sessionId);
			const dumped = path.join(trashDir(), stamp, target.sessionId);
			let index = 0;
			for (const dir of target.dirs) {
				bytes += await dirBytes(dir);
				index += 1;
				const dest = path.join(dumped, `log-${index}`);
				await fsp.mkdir(path.dirname(dest), { recursive: true });
				try {
					await movePath(dir, dest);
				} catch {
					await fsp.rm(dir, { recursive: true, force: true });
				}
			}
			if (target.cacheFile !== '') {
				try { bytes += (await fsp.lstat(target.cacheFile)).size; } catch { /* 忽略 */ }
				const dest = path.join(dumped, 'projcache.json');
				await fsp.mkdir(path.dirname(dest), { recursive: true });
				try {
					await movePath(target.cacheFile, dest);
				} catch {
					await fsp.rm(target.cacheFile, { force: true });
				}
			}
			// 会话没了，它的归档夹（<会话名>-<8位ID>）也一起进回收站
			let archiveIndex = 0;
			for (const archiveDir of Array.isArray(target.archives) ? target.archives : []) {
				archiveIndex += 1;
				const dest = path.join(dumped, `archive-${archiveIndex}`);
				await fsp.mkdir(path.dirname(dest), { recursive: true });
				try { await movePath(archiveDir, dest); } catch { /* 单个夹子失败不影响整体 */ }
			}
			try { await forgetSessionsInManifests([target.sessionId]); } catch { /* 清单清理是尽力而为 */ }
			try { await registry?.unarchiveSession?.(target.sessionId); } catch { /* 集合里没有也无所谓 */ }
			deleted.push({ sessionId: target.sessionId, title: target.title, bytes, detached, archives: Array.isArray(target.archives) ? target.archives.length : 0 });
			freedBytes += bytes;
		} catch (err) {
			remains.push({ sessionId: target.sessionId, title: target.title, reason: String(err?.message ?? err) });
		}
	}
	report({ active: false, phase: 'purge', index, total: snapshot.sessions.length, freedBytes });
	return {
		deleted,
		remains,
		freedBytes,
		remaining: Math.max(0, snapshot.totals.count - deleted.length)
	};
}

//#endregion

//#region 工作区文件夹安全改名
//
// DSH 的工作区注册表与会话档案都记绝对路径；Finder 里直接改名会让两者一起失效。
// 这里把「改名/换父目录」做成一个事务：预检 → 备份 → 目录改名 → repoint 注册表与
// 会话档案 → 改写所有会话事件里的旧绝对路径 → 校验。任何一步失败都尽量回到原状。

function validFolderName(raw) {
	const name = String(raw ?? '').trim();
	if (name === '') throw new Error('新文件夹名称不能为空');
	if (name === '.' || name === '..') throw new Error('新文件夹名称不能是 . 或 ..');
	if (/[\/\\\0]/.test(name) || name.includes(':')) throw new Error('新文件夹名称不能包含 / \\ : 或空字符');
	if (Buffer.byteLength(name, 'utf8') > 255) throw new Error('新文件夹名称过长（最多 255 字节）');
	return name;
}

function canonicalDiskPath(target) {
	const absolute = path.resolve(String(target));
	try { return fs.realpathSync.native(absolute); } catch { return absolute; }
}

function sameAbsolutePath(a, b) {
	return canonicalDiskPath(a) === canonicalDiskPath(b);
}

async function backupFileTo(file, backupDir, name) {
	if (!(await pathExists(file))) return undefined;
	await fsp.mkdir(backupDir, { recursive: true });
	const target = path.join(backupDir, name);
	await fsp.copyFile(file, target);
	return target;
}

async function collectWorkspaceSessionIds(ctx, entity, oldPath) {
	const ids = new Set();
	try {
		const headers = await listPersistenceHeaders(ctx.sessionPersistence);
		for (const header of headers) {
			if (typeof header?.cwd === 'string' && sameAbsolutePath(header.cwd, oldPath)) ids.add(String(header.id));
		}
	} catch { /* 以实体记账为准 */ }
	try {
		for (const id of rawRecordSessionIds(entity)) ids.add(String(id));
	} catch { /* ignore */ }
	return [...ids];
}

async function preflightWorkspaceRename(ctx, entity, oldPath, newPath, sessionIds) {
	const blocked = [];
	const warnings = [];
	for (const sessionId of sessionIds) {
		try {
			assertNoResidentWriter(ctx, sessionId);
		} catch (err) {
			blocked.push({ sessionId, reason: String(err?.message ?? err) });
			continue;
		}
		const log = await locateSessionLog(sessionId);
		if (!log) warnings.push({ sessionId, reason: '会话档案缺失或尚未落盘，跳过日志改写' });
	}
	return { blocked, warnings };
}

async function collectMissingWorkspaceReferences(ctx, sessionIds, oldPath, newPath) {
	const missing = [];
	const seen = new Set();
	for (const sessionId of sessionIds) {
		let events;
		try { events = await readSessionEvents(ctx, sessionId); } catch { continue; }
		for (const event of events) {
			if (event?.type !== 'deliverables/presented') continue;
			const files = Array.isArray(event?.data?.files) ? event.data.files : [];
			for (const item of files) {
				const raw = typeof item === 'string' ? item : item?.path;
				if (typeof raw !== 'string' || !path.isAbsolute(raw)) continue;
				const rel = relativeInside(oldPath, raw);
				const mapped = rel === undefined ? raw : path.join(newPath, rel);
				const key = `${sessionId}:${mapped}`;
				if (seen.has(key)) continue;
				seen.add(key);
				if (fs.existsSync(raw) || fs.existsSync(mapped)) continue;
				missing.push({ sessionId, rel: relativeInside(newPath, mapped) ?? path.basename(mapped) });
				if (missing.length >= 50) return missing;
			}
		}
	}
	return missing;
}

async function rewriteWorkspaceManifest(workspaceId, oldPath, newPath, backupDir) {
	const file = manifestPath(workspaceId);
	let text = '';
	try { text = await fsp.readFile(file, 'utf8'); } catch { return { rewritten: false, backup: undefined }; }
	const next = text.split(oldPath).join(newPath);
	if (next === text) return { rewritten: false, backup: undefined };
	const backup = await backupFileTo(file, backupDir, `manifest-${workspaceId}.json`);
	await writeJsonAtomic(file, JSON.parse(next));
	return { rewritten: true, backup };
}

async function renameWorkspaceFolder(ctx, payload = {}) {
	const registry = peekService(ctx, 'workspaceRegistry');
	if (!registry) return fail('unsupported', '工作区注册表服务不可用');
	const persistence = peekService(ctx, 'sessionPersistence');
	const serviceCtx = {
		get: (key) => ctx?.get?.(key),
		workspaceRegistry: registry,
		sessionPersistence: persistence
	};
	const workspaceId = typeof payload.workspaceId === 'string' ? payload.workspaceId.trim() : '';
	if (workspaceId === '') return fail('bad-request', '缺少 workspaceId');
	const entity = registry.get(workspaceId);
	if (!entity) return fail('not-found', `找不到工作区 ${workspaceId}`);

	const entityDir = workspacePathOf(registry, entity);
	if (typeof entityDir !== 'string') return fail('unsupported', '工作区实体没有可用的主目录登记');
	const oldPath = path.resolve(entityDir);
	if (!(await isDirectory(oldPath))) return fail('not-found', `工作区目录不存在：${oldPath}`);

	let newName;
	try { newName = validFolderName(payload.newName); } catch (err) { return fail('bad-request', String(err.message ?? err)); }

	let parent = path.dirname(oldPath);
	if (typeof payload.newParent === 'string' && payload.newParent.trim() !== '') {
		parent = path.resolve(payload.newParent.trim());
		if (!(await isDirectory(parent))) return fail('bad-request', `新父目录不存在或不是文件夹：${parent}`);
	}
	const newPath = path.join(parent, newName);
	if (sameAbsolutePath(oldPath, newPath)) return fail('noop', '新旧路径相同，无需改名');
	if (relativeInside(oldPath, newPath) !== undefined) return fail('bad-request', '新路径不能位于旧工作区目录内部');
	if (await pathExists(newPath)) return fail('conflict', `目标路径已存在：${newPath}`);

	try {
		const oldStat = await fsp.stat(oldPath);
		const parentStat = await fsp.stat(parent);
		if (oldStat.dev !== parentStat.dev) return fail('cross-device', '新父目录与工作区不在同一磁盘卷，无法原子改名；请选择同一卷内的目录');
	} catch (err) {
		return fail('bad-request', `无法检查磁盘卷：${String(err?.message ?? err)}`);
	}

	const sessionIds = await collectWorkspaceSessionIds(serviceCtx, entity, oldPath);
	const preflight = await preflightWorkspaceRename(serviceCtx, entity, oldPath, newPath, sessionIds);
	const blocked = preflight.blocked;
	const missingFiles = await collectMissingWorkspaceReferences(serviceCtx, sessionIds, oldPath, newPath);
	const plan = {
		dryRun: true,
		workspaceId,
		title: entity.title,
		from: oldPath,
		to: newPath,
		sessionCount: sessionIds.length,
		blocked,
		missingFiles,
		warnings: preflight.warnings
	};
	if (payload.dryRun === true || payload.confirm !== true) {
		return ok({ ...plan, needsConfirm: payload.dryRun !== true });
	}
	if (blocked.length > 0) {
		return fail('busy', `还有 ${blocked.length} 个会话仍驻留内存，已停止改名；请先关闭这些会话或重启 DSH。`, { blocked });
	}

	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const backupDir = path.join(homeDir(), 'workspace-rename-backup', stamp);
	const workspaceFile = path.join(homeDir(), 'storages', 'workspace.json');
	const workspaceBackup = await backupFileTo(workspaceFile, backupDir, 'workspace.json');

	try {
		await fsp.rename(oldPath, newPath);
	} catch (err) {
		const code = err?.code === 'EXDEV' ? 'cross-device' : 'rename-failed';
		return fail(code, `目录改名失败：${String(err?.message ?? err)}`);
	}

	let repointed;
	try {
		repointed = await repointWorkspace(serviceCtx, { workspaceId, fromPath: oldPath, newPath });
	} catch (err) {
		// repoint 在改注册表之前失败时，实体仍指向旧路径；此时可以安全把目录改回去。
		let rolledBack = false;
		try {
			const currentPath = workspacePathOf(registry, registry.get(workspaceId));
			if (currentPath && sameAbsolutePath(currentPath, oldPath) && await pathExists(newPath) && !(await pathExists(oldPath))) {
				await fsp.rename(newPath, oldPath);
				rolledBack = true;
			}
		} catch { /* 保留现场并报告 */ }
		if (rolledBack && workspaceBackup) {
			try { await fsp.copyFile(workspaceBackup, workspaceFile); } catch { /* 内存注册表未变，文件备份仅兜底 */ }
		}
		return fail('repoint-failed', `${rolledBack ? '注册表重定向失败，目录已回滚' : '注册表重定向失败，目录可能已改名'}：${String(err?.message ?? err)}`, { rolledBack, backupDir });
	}

	const affected = [...new Set([...sessionIds, ...(repointed.moved ?? []).map((item) => String(item.sessionId)), ...(repointed.skipped ?? []).map((item) => String(item.sessionId))])];
	let rewritten = 0;
	const rewriteErrors = [];
	for (const sessionId of affected) {
		try {
			const result = await rewriteSessionPaths(sessionId, [{ from: oldPath, to: newPath }]);
			if (result?.changed) rewritten += result.changed;
			if (result?.skipped) rewriteErrors.push({ sessionId, reason: result.skipped });
		} catch (err) {
			rewriteErrors.push({ sessionId, reason: String(err?.message ?? err) });
		}
	}

	const manifestResult = await rewriteWorkspaceManifest(workspaceId, oldPath, newPath, backupDir).catch((err) => ({ rewritten: false, error: String(err?.message ?? err) }));
	const finalPath = workspacePathOf(registry, registry.get(workspaceId));
	const pathOk = typeof finalPath === 'string' && sameAbsolutePath(finalPath, newPath);
	const warnings = preflight.warnings.map((item) => `${item.sessionId}: ${item.reason}`);
	if (!pathOk) warnings.push('注册表路径未能指向新目录');
	if ((repointed.skipped ?? []).length > 0) warnings.push(`${repointed.skipped.length} 个会话档案未能迁移`);
	if (rewriteErrors.length > 0) warnings.push(`${rewriteErrors.length} 个会话日志未能改写`);
	if (manifestResult?.error) warnings.push(`整理清单改写失败：${manifestResult.error}`);
	if (missingFiles.length > 0) warnings.push(`${missingFiles.length} 个会话引用的文件在磁盘上不存在，相关卡片仍会打不开`);
	return ok({
		dryRun: false,
		workspaceId,
		title: entity.title,
		from: oldPath,
		to: newPath,
		sessionCount: sessionIds.length,
		moved: repointed.movedCount ?? 0,
		skipped: repointed.skipped ?? [],
		rewritten,
		rewriteErrors,
		manifestRewritten: Boolean(manifestResult?.rewritten),
		pathOk,
		backupDir,
		missingFiles,
		warnings
	});
}
//#endregion

function createDispatch(ctx, logger) {
	const state = {
		running: false,
		purging: false,
		lastResult: null,
		lastError: '',
		lastPurge: null,
		progress: {
			phase: 'idle',
			active: false,
			workspaceIndex: 0,
			workspaceTotal: 0,
			workspaceTitle: '',
			sessionIndex: 0,
			sessionTotal: 0,
			sessionTitle: '',
			index: 0,
			total: 0,
			moved: 0,
			renamed: 0,
			migrated: 0,
			freedBytes: 0,
			message: '',
			error: '',
			startedAt: 0,
			finishedAt: 0
		}
	};
	const progress = (patch) => {
		if (patch && typeof patch === 'object') Object.assign(state.progress, patch);
	};
	const dispatch = async (endpoint, payload = {}) => {
		try {
			switch (endpoint) {
				case 'tidy.status':
					return ok({
						pluginVersion: PLUGIN_VERSION,
						busy: state.running,
						lastResult: state.lastResult,
						lastError: state.lastError,
						purging: state.purging,
						lastPurge: state.lastPurge,
						progress: state.progress,
						manifestDir: manifestDir()
					});
				case 'tidy.preview':
				case 'tidy.apply': {
					if (state.running) return fail('busy', '上一次整理还在进行中');
					state.running = true;
					Object.assign(state.progress, {
						phase: endpoint === 'tidy.preview' ? 'preview' : 'tidy',
						active: true,
						workspaceIndex: 0,
						workspaceTotal: 0,
						workspaceTitle: '',
						sessionIndex: 0,
						sessionTotal: 0,
						sessionTitle: '',
						moved: 0,
						renamed: 0,
						migrated: 0,
						message: '准备整理…',
						error: '',
						startedAt: Date.now(),
						finishedAt: 0
					});
					try {
						const result = await runTidy(ctx, {
							preview: endpoint === 'tidy.preview',
							workspaceId: payload?.workspaceId,
								onProgress: progress
						});
						if (result.ok) {
							state.lastResult = { at: Date.now(), mode: result.value.mode, totals: result.value.totals };
							state.lastError = '';
						} else {
							state.lastError = result.error.message;
						}
						progress({ active: false, finishedAt: Date.now(), message: result?.ok ? '整理完成' : '整理失败' });
						return result;
					} finally {
						state.running = false;
					}
				}
				case 'tidy.progress':
					return ok({ ...state.progress, running: state.running, purging: state.purging });
				case 'tidy.archived':
					return ok(await collectArchivedSessions(ctx));
				case 'tidy.purgeArchived': {
					if (payload?.confirm !== true) return fail('confirm-required', '清理已归档会话需要二次确认');
					if (state.purging) return fail('busy', '上一次清理还在进行中');
					state.purging = true;
					Object.assign(state.progress, { phase: 'purge', active: true, index: 0, total: 0, freedBytes: 0, sessionTitle: '', message: '准备清理…', startedAt: Date.now(), finishedAt: 0 });
					try {
						const result = await purgeArchivedSessions(ctx, { ...payload, onProgress: progress });
						state.lastPurge = { at: Date.now(), deleted: result.deleted.length, freedBytes: result.freedBytes };
						return ok(result);
					} finally {
						state.purging = false;
					}
				}
				case 'tidy.open': {
					const target = typeof payload?.path === 'string' ? payload.path : '';
					if (target === '' || !pathExistsSync(target)) return fail('not-found', '路径不存在');
					await openPath(target);
					return ok({ opened: target });
				}
				case 'tidy.workspaceList': {
					const registry = peekService(ctx, 'workspaceRegistry');
					const items = (registry?.list?.() ?? []).map((entity) => ({
						workspaceId: entity.id,
						title: entity.title ?? '',
						path: workspacePathOf(registry, entity) ?? '',
						sessionCount: (() => { try { return [...entity.sessionIds].length; } catch { return 0; } })()
					})).filter((item) => item.workspaceId && item.path);
					return ok({ items });
				}
				case 'tidy.workspaceRename':
					return await renameWorkspaceFolder(ctx, payload ?? {});
				default:
					return fail('bad-request', `unknown endpoint '${endpoint}'`);
			}
		} catch (err) {
			logger.warn(`RPC ${endpoint} 失败: ${err?.message ?? err}`);
			return fail('internal-error', String(err?.message ?? err));
		}
	};
	return dispatch;
}

function openPath(target) {
	return new Promise((resolve, reject) => {
		const platform = process.platform;
		const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'explorer' : 'xdg-open';
		execFile(command, [target], (err) => (err ? reject(err) : resolve()));
	});
}

export function apply(ctx) {
	const logger = loggerOf(ctx);
	mountAgentTools(ctx, logger);

	const mount = (owner) => {
		const connection = owner?.connection;
		const rawConnection = connection?.[Symbol.for('cordis.original')] ?? connection;
		const scoped = rawConnection?.[Symbol.for('cordis.extend')]?.({ ctx: owner }) ?? connection;
		if (typeof scoped?.rpc?.handle !== 'function') {
			logger.warn('connection.rpc.handle 不可用，面板与预览不可用');
			return;
		}
		const dispose = scoped.rpc.handle(CHANNEL, createDispatch(ctx, logger), { authority: 'loopback' });
		owner.effect?.(() => () => { try { dispose?.(); } catch { /* 忽略 */ } }, 'session-tidy: rpc dispose');
	};
	// rpc.handle 需要在同时拿到 connection 与 webServer 的注入上下文里注册，
	// 否则 HTTP 路由不会挂到 webServer 上，客户端会收到 405。
	if (typeof ctx.inject === 'function') ctx.inject(['connection', 'webServer'], mount);
	else mount(ctx);

	// 已并入的 workspace mover（原 dsh-workspace-mover 2.4.2，MIT）：拖拽/批量/向导/救援面板/5 个工具
	const mountMover = (moverCtx) => {
		try {
			applyWorkspaceMover(moverCtx);
			logger.info?.('workspace mover 已并入挂载');
		} catch (err) {
			logger.warn(`workspace mover 挂载失败：${err?.message ?? err}`);
		}
	};
	// mover 原本以 inject: ['workspaceRegistry','sessionPersistence'] 挂载，这里保持同样的注入上下文
	if (typeof ctx.inject === 'function') ctx.inject(['workspaceRegistry', 'sessionPersistence'], mountMover);
	else mountMover(ctx);

	// 会话改名 → 归档夹跟随（事件驱动；失败只记日志）
	const timers = new Map();
	const schedule = (sessionId, title) => {
		const previous = timers.get(sessionId);
		if (previous) clearTimeout(previous);
		timers.set(sessionId, setTimeout(async () => {
			timers.delete(sessionId);
			try {
				const renamed = await renameSessionArchive(ctx, sessionId, title);
				if (renamed) logger.info(`会话 ${sessionId} 改名，归档夹已跟随：${title}`);
			} catch (err) {
				logger.warn(`改名跟随失败 ${sessionId}: ${err?.message ?? err}`);
			}
		}, 600));
	};
	try {
		ctx.on?.('session/event', (session, event) => {
			if (event?.type !== 'session/title') return;
			const title = event?.data?.title;
			const sessionId = session?.id;
			if (typeof title !== 'string' || title.trim() === '' || typeof sessionId !== 'string') return;
			schedule(sessionId, title.trim());
		});
	} catch (err) {
		logger.warn(`无法监听 session/event：${err?.message ?? err}`);
	}
	ctx.effect?.(() => () => {
		for (const timer of timers.values()) clearTimeout(timer);
		timers.clear();
	}, 'session-tidy: title timers');
}

export { CHANNEL, shortId, folderNameFor, sanitizeName, PLUGIN_VERSION };

/** 仅供本仓库测试使用。 */
export const _internals = {
	runTidy,
	collectWorkspacePlan,
	renameSessionArchive,
	resolveOwnedFiles,
	summarizeEvents,
	shellOutputPaths,
	repairLink,
	manifestPath,
	readSessionEventsFromDisk,
	locateSessionLog,
	rewriteSessionPaths,
	convertLegacyLinks,
	repairArchivedReferences,
	collectWorkspacePathStrings,
	REF_REPAIR_VERSION,
	buildChildSessionIndex,
	childCwdInside,
	collectChildOwnedFiles,
	collectArchivedSessions,
	purgeArchivedSessions,
	tidyTrust,
	createAgentTools,
	renameWorkspaceFolder,
	collectMissingWorkspaceReferences,
	repairSessionMetadata,
	TRUSTED_ROOTS
};
