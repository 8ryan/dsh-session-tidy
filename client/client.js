// dsh-session-tidy — client half（侧边栏图标 + 「会话整理」主面板）
window.__ModuleLoader__.load({
	id: "dsh-session-tidy",
	factory: function (require) {
		var React = require("react");
		var h = React.createElement;

		var CHANNEL = "/session-tidy";
		var SETTINGS_SLOT = "settings.section";
		var PANEL_ID = "session-tidy";
		var inject = ["connection", "slots"];

		//#region 图标
		function TidyIcon(props) {
			var size = props.size || 16;
			var color = props.active ? "var(--dsw-alias-brand-primary)" : "var(--dsw-alias-label-secondary)";
			return h("svg", {
				width: size,
				height: size,
				viewBox: "0 0 16 16",
				fill: "none",
				stroke: color,
				strokeWidth: 1.25,
				strokeLinecap: "round",
				strokeLinejoin: "round",
				"aria-hidden": "true"
			}, [
				h("path", { key: "folder", d: "M1.5 3.9c0-.5.4-.9.9-.9h3.2l1.3 1.6h6.7c.5 0 .9.4.9.9v6.6c0 .5-.4.9-.9.9H2.4a.9.9 0 0 1-.9-.9z" }),
				h("path", { key: "line", d: "M4.4 9.6h7.2" }),
				h("path", { key: "arrow", d: "M9.6 7.4 11.8 9.6l-2.2 2.2" })
			]);
		}
		//#endregion

		//#region 样式
		var styles = {
			wrap: { display: "flex", flexDirection: "column", height: "100%", minHeight: 0, background: "var(--dsw-alias-bg-base)", color: "var(--dsw-alias-label-primary)" },
			head: { display: "flex", alignItems: "center", gap: 8, padding: "10px 14px", borderBottom: "1px solid var(--dsw-alias-border-l1)", flex: "0 0 auto" },
			title: { fontSize: 13, fontWeight: 600, marginRight: "auto" },
			hint: { fontSize: 11, color: "var(--dsw-alias-label-secondary)" },
			body: { flex: "1 1 auto", overflow: "auto", minHeight: 0, padding: "10px 14px 18px" },
			btn: { fontSize: 12, lineHeight: "20px", padding: "0 10px", borderRadius: 6, cursor: "pointer", border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-alias-bg-layer-1)", color: "var(--dsw-alias-label-primary)" },
			btnPrimary: { fontSize: 12, lineHeight: "20px", padding: "0 10px", borderRadius: 6, cursor: "pointer", fontWeight: 600, border: "1px solid var(--dsw-alias-brand-primary)", background: "color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, transparent)", color: "var(--dsw-alias-brand-primary)" },
			btnDisabled: { opacity: 0.5, cursor: "default" },
			btnDanger: { color: "var(--dsw-alias-state-error-primary)", borderColor: "var(--dsw-alias-state-error-primary)", background: "transparent" },
			toolbar: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, padding: "10px 14px 0", flex: "0 0 auto" },
			card: { border: "1px solid var(--dsw-alias-border-l1)", borderRadius: 8, marginBottom: 12, overflow: "hidden", background: "var(--dsw-alias-bg-layer-1)" },
			cardHead: { display: "flex", alignItems: "baseline", gap: 8, padding: "8px 10px", borderBottom: "1px solid var(--dsw-alias-border-l1)" },
			cardTitle: { fontSize: 12, fontWeight: 600 },
			cardPath: { fontSize: 11, color: "var(--dsw-alias-label-secondary)", fontFamily: "var(--dsw-font-mono, ui-monospace, monospace)", wordBreak: "break-all" },
			row: { display: "flex", alignItems: "center", gap: 8, padding: "6px 10px", borderTop: "1px solid var(--dsw-alias-border-l1)", cursor: "pointer", fontSize: 12 },
			rowName: { flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
			badge: { fontSize: 10, padding: "1px 6px", borderRadius: 999, border: "1px solid currentColor", whiteSpace: "nowrap" },
			meta: { fontSize: 11, color: "var(--dsw-alias-label-secondary)", whiteSpace: "nowrap" },
			files: { padding: "2px 10px 8px 26px", fontSize: 11, color: "var(--dsw-alias-label-secondary)", fontFamily: "var(--dsw-font-mono, ui-monospace, monospace)", wordBreak: "break-all" },
			empty: { fontSize: 12, color: "var(--dsw-alias-label-secondary)", lineHeight: 1.7, padding: "6px 0" },
			banner: { fontSize: 12, padding: "8px 10px", borderRadius: 8, marginBottom: 12, border: "1px solid var(--dsw-alias-border-l1)", lineHeight: 1.6 },
			summary: { display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 12 },
			chip: { fontSize: 11, padding: "2px 8px", borderRadius: 999, background: "var(--dsw-alias-bg-layer-2)", color: "var(--dsw-alias-label-secondary)" },
			link: { color: "var(--dsw-alias-brand-primary)", cursor: "pointer", textDecoration: "none" }
		};

		var STATUS = {
			done: { label: "已整理", color: "var(--dsw-alias-state-success-primary)" },
			partial: { label: "部分失败", color: "var(--dsw-alias-state-warn-primary)" },
			clean: { label: "已就绪", color: "var(--dsw-alias-state-success-primary)" },
			empty: { label: "无文件", color: "var(--dsw-alias-state-idle-primary)" },
			skipped: { label: "跳过", color: "var(--dsw-alias-label-secondary)" },
			error: { label: "失败", color: "var(--dsw-alias-state-error-primary)" },
			preview: { label: "待整理", color: "var(--dsw-alias-brand-primary)" }
		};
		//#endregion

		function makeRpc(connection) {
			return async function call(endpoint, payload) {
				var res = await connection.rpc.call(CHANNEL, endpoint, payload || {});
				if (res && typeof res === "object" && Object.prototype.hasOwnProperty.call(res, "ok")) {
					if (res.ok === false) {
						var message = res.error && res.error.message ? res.error.message : "请求失败";
						throw new Error(message);
					}
					return res.value;
				}
				return res;
			};
		}

		function StatusBadge(props) {
			var meta = STATUS[props.status] || STATUS.empty;
			return h("span", { style: Object.assign({}, styles.badge, { color: meta.color }) }, props.label || meta.label);
		}

		function SessionRow(props) {
			var row = props.row;
			var open = props.open;
			var onToggle = props.onToggle;
			var parts = [];
			if (row.files && row.files.length > 0) parts.push(row.files.length + " 个文件");
			if (row.moved > 0) parts.push("移动 " + row.moved);
			if (row.linked > 0) parts.push("修链接 " + row.linked);
			if (row.renamed && row.previousFolder) parts.push("已改名");
			if (row.migrated) parts.push("已从其他工作区搬来");
			var note = row.error || row.reason || "";
			return h("div", { key: row.sessionId, style: { borderTop: "1px solid var(--dsw-alias-border-l1)" } }, [
				h("div", {
					key: "row",
					style: styles.row,
					onClick: row.files && row.files.length > 0 ? onToggle : undefined,
					title: note
				}, [
					h("span", { key: "name", style: styles.rowName }, row.folder || row.title || row.sessionId),
					note ? h("span", { key: "note", style: styles.meta, title: note }, note.length > 18 ? note.slice(0, 18) + "…" : note) : null,
					parts.length ? h("span", { key: "meta", style: styles.meta }, parts.join(" · ")) : null,
					row.running ? h(StatusBadge, { key: "run", status: "skipped", label: "进行中" }) : null,
					h(StatusBadge, { key: "status", status: row.status })
				]),
				open && row.files && row.files.length > 0
					? h("div", { key: "files", style: styles.files }, row.files.map(function (file) {
						return h("div", { key: file }, file);
					}))
					: null
			]);
		}

		function WorkspaceCard(props) {
			var group = props.group;
			var onOpen = props.onOpen;
			var counts = group.counts || {};
			var rows = group.rows || [];
			var expanded = props.expanded;
			var toggle = props.toggle;
			return h("div", { style: styles.card }, [
				h("div", { key: "head", style: styles.cardHead }, [
					h("span", { key: "t", style: styles.cardTitle }, group.workspace.title || group.workspace.workspaceId),
					h("span", { key: "p", style: styles.cardPath }, group.workspace.path),
					h("span", {
						key: "open",
						style: Object.assign({}, styles.meta, styles.link, { marginLeft: "auto" }),
						onClick: function () { onOpen(group.workspace.path); }
					}, "打开文件夹")
				]),
				h("div", { key: "sum", style: { padding: "6px 10px", display: "flex", gap: 6, flexWrap: "wrap" } }, [
					h("span", { key: "c1", style: styles.chip }, "会话 " + (counts.sessions || 0)),
					h("span", { key: "c2", style: styles.chip }, "整理 " + (counts.done || 0)),
					h("span", { key: "c3", style: styles.chip }, "移动文件 " + (counts.moved || 0)),
					h("span", { key: "c4", style: styles.chip }, "改名 " + (counts.renamed || 0)),
					h("span", { key: "c4b", style: styles.chip }, "搬迁 " + (counts.migrated || 0)),
					h("span", { key: "c5", style: styles.chip }, "跳过 " + (counts.skipped || 0)),
					(counts.errors || 0) > 0 ? h("span", { key: "c6", style: Object.assign({}, styles.chip, { color: "var(--dsw-alias-state-error-primary)" }) }, "异常 " + counts.errors) : null
				]),
				group.error ? h("div", { key: "err", style: { padding: "0 10px 8px", fontSize: 11, color: "var(--dsw-alias-state-error-primary)" } }, group.error) : null,
				rows.length === 0
					? h("div", { key: "none", style: Object.assign({}, styles.empty, { padding: "6px 10px 10px" }) }, "这个工作区没有会话。")
					: rows.map(function (row) {
						var key = row.sessionId;
						return h(SessionRow, {
							key: key,
							row: row,
							open: !!expanded[key],
							onToggle: function () { toggle(key); }
						});
					})
			]);
		}

		function TidyPanel(props) {
			var call = props.rpcCall;
			var stateRef = React.useState({
				loading: true, busy: false, result: null, error: "", status: null, auto: false,
				archivePhase: "idle", archiveData: null, archiveResult: null, archiveError: ""
			});
			var state = stateRef[0];
			var setState = stateRef[1];
			var expandedRef = React.useState({});
			var expanded = expandedRef[0];
			var setExpanded = expandedRef[1];
			var autoRef = React.useRef(false);

			function start(mode) {
				if (!call) return;
				setState(function (prev) { return Object.assign({}, prev, { busy: true, error: "" }); });
				call(mode === "apply" ? "tidy.apply" : "tidy.preview", {}).then(function (value) {
					setState(function (prev) {
						return Object.assign({}, prev, { busy: false, result: value, error: "" });
					});
				}).catch(function (err) {
					setState(function (prev) {
						return Object.assign({}, prev, { busy: false, error: String(err && err.message || err) });
					});
				});
			}

			React.useEffect(function () {
				var alive = true;
				if (!call) return undefined;
				call("tidy.status", {}).then(function (status) {
					if (!alive) return;
					setState(function (prev) {
						return Object.assign({}, prev, { loading: false, status: status });
					});
					// 点开面板即自动整理一次：整理、改名、跨工作区搬迁一次做完
					if (autoRef.current) return;
					if (status && status.busy === true) return;
					autoRef.current = true;
					setState(function (prev) { return Object.assign({}, prev, { auto: true }); });
					// 等宿主把 persistence / 工作区注册表热起来再读会话日志，避免刚重载时读不到
					window.setTimeout(function () {
						if (!alive) return;
						start("apply");
					}, 700);
				}).catch(function (err) {
					if (!alive) return;
					setState(function (prev) {
						return Object.assign({}, prev, { loading: false, error: String(err && err.message || err) });
					});
				});
				return function () { alive = false; };
			}, [call]);

			var openPath = function (target) {
				if (!call) return;
				call("tidy.open", { path: target }).catch(function () { /* 打不开就算了 */ });
			};

			var formatBytes = function (bytes) {
				var n = Number(bytes) || 0;
				if (n <= 0) return "0 B";
				var units = ["B", "KB", "MB", "GB", "TB"];
				var i = 0;
				var value = n;
				while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1; }
				return (i === 0 ? String(Math.round(value)) : value.toFixed(1)) + " " + units[i];
			};

			// 清理已归档会话：先列再删，删除前必须再点一次「确认清理」
			var openArchive = function () {
				if (!call) return;
				setState(function (prev) {
					return Object.assign({}, prev, { archivePhase: "loading", archiveError: "", archiveResult: null });
				});
				call("tidy.archived", {}).then(function (data) {
					setState(function (prev) { return Object.assign({}, prev, { archivePhase: "confirm", archiveData: data }); });
				}).catch(function (err) {
					setState(function (prev) {
						return Object.assign({}, prev, { archivePhase: "idle", archiveError: String(err && err.message || err) });
					});
				});
			};

			var purgeArchive = function () {
				if (!call) return;
				setState(function (prev) { return Object.assign({}, prev, { archivePhase: "purging", archiveError: "" }); });
				call("tidy.purgeArchived", { confirm: true }).then(function (res) {
					setState(function (prev) {
						return Object.assign({}, prev, { archivePhase: "done", archiveData: null, archiveResult: res });
					});
				}).catch(function (err) {
					setState(function (prev) {
						return Object.assign({}, prev, { archivePhase: "confirm", archiveError: String(err && err.message || err) });
					});
				});
			};

			var closeArchive = function () {
				setState(function (prev) {
					return Object.assign({}, prev, { archivePhase: "idle", archiveData: null, archiveResult: null, archiveError: "" });
				});
			};

			function renderArchive() {
				if (state.archivePhase === "idle") return null;
				if (state.archivePhase === "loading") {
					return h("div", { style: styles.banner }, "正在读取已归档会话…");
				}
				if (state.archivePhase === "purging") {
					return h("div", { style: styles.banner }, "正在清理已归档会话…");
				}
				if (state.archivePhase === "done") {
					var done = state.archiveResult || { deleted: [], remains: [], freedBytes: 0, remaining: 0 };
					return h("div", { style: styles.banner }, [
						h("div", { key: "h", style: { fontWeight: 600 } },
							"已清理 " + (done.deleted ? done.deleted.length : 0) + " 个已归档会话，释放 " + formatBytes(done.freedBytes)),
						done.remains && done.remains.length > 0
							? h("div", { key: "r", style: { color: "var(--dsw-alias-state-warn-primary)", marginTop: 4 } },
								"未清理 " + done.remains.length + " 个：" + done.remains.map(function (item) { return item.title + "（" + item.reason + "）"; }).join("、"))
							: null,
						h("div", { key: "a", style: { marginTop: 8, display: "flex", gap: 8 } }, [
							h("button", { key: "close", type: "button", style: styles.btn, onClick: closeArchive }, "关闭")
						])
					]);
				}
				var data = state.archiveData || { sessions: [], totals: { count: 0, bytes: 0 } };
				var list = data.sessions || [];
				var shown = list.slice(0, 12);
				return h("div", { style: styles.banner }, [
					h("div", { key: "h", style: { fontWeight: 600 } },
						"已归档会话 " + (data.totals ? data.totals.count : list.length) + " 个 · 共占 " + formatBytes(data.totals ? data.totals.bytes : 0)),
					h("div", { key: "warn", style: { color: "var(--dsw-alias-state-error-primary)", marginTop: 2 } },
						list.length === 0 ? "当前没有已归档的会话。" : "清理会把日志与缓存移入 ~/.dsh/.tidy-trash/<时间戳>/，确认无误后自己删掉该目录即可。"),
					state.archiveError
						? h("div", { key: "err", style: { color: "var(--dsw-alias-state-error-primary)", marginTop: 4 } }, state.archiveError)
						: null,
					shown.map(function (item) {
						return h("div", { key: item.sessionId, style: { display: "flex", gap: 8, alignItems: "baseline", padding: "4px 0", borderTop: "1px solid var(--dsw-alias-border-l1)", marginTop: 4 } }, [
							h("span", { key: "t", style: Object.assign({}, styles.rowName, { flex: "1 1 auto" }) }, item.title),
							h("span", { key: "w", style: styles.meta }, item.workspaceTitle || "未归属"),
							h("span", { key: "b", style: styles.meta }, formatBytes(item.bytes))
						]);
					}),
					list.length > shown.length
						? h("div", { key: "more", style: Object.assign({}, styles.meta, { marginTop: 4 }) }, "还有 " + (list.length - shown.length) + " 个未列出")
						: null,
					h("div", { key: "a", style: { marginTop: 8, display: "flex", gap: 8 } }, [
						list.length > 0
							? h("button", { key: "ok", type: "button", style: Object.assign({}, styles.btn, styles.btnDanger), onClick: purgeArchive }, "确认清理")
							: null,
						h("button", { key: "cancel", type: "button", style: styles.btn, onClick: closeArchive }, "取消")
					])
				]);
			}

			var toggle = function (key) {
				setExpanded(function (prev) {
					var next = Object.assign({}, prev);
					next[key] = !next[key];
					return next;
				});
			};

			var result = state.result;
			var busy = state.busy;
			var totals = result && result.totals ? result.totals : null;
			var disabled = busy || state.loading;

			var embedded = props && props.embedded === true;
			var hideTitle = props && props.hideTitle === true;
			var wrapStyle = embedded ? Object.assign({}, styles.wrap, { height: "auto", background: "transparent" }) : styles.wrap;
			var headStyle = embedded ? Object.assign({}, styles.head, { padding: "0 0 6px", borderBottom: "none" }) : styles.head;
			var toolbarStyle = embedded ? Object.assign({}, styles.toolbar, { padding: "8px 0 0" }) : styles.toolbar;
			var bodyStyle = embedded ? Object.assign({}, styles.body, { overflow: "visible", padding: "10px 0 18px" }) : styles.body;

			return h("div", { style: wrapStyle }, [
				h("div", { key: "head", style: headStyle }, [
					hideTitle ? null : h("span", { key: "t", style: styles.title }, "会话整理"),
					h("span", { key: "h", style: hideTitle ? Object.assign({}, styles.hint, { marginRight: "auto" }) : styles.hint }, busy ? "正在整理…" : result ? (result.mode === "preview" ? "预览结果" : "已整理") : "把会话产物归到「会话名-8位ID」文件夹"),
					state.status && state.status.pluginVersion
						? h("span", { key: "v", style: styles.meta }, "v" + state.status.pluginVersion)
						: null,
				]),
					h("div", { key: "toolbar", style: toolbarStyle }, [
					h("button", {
						key: "preview",
						type: "button",
						style: Object.assign({}, styles.btn, disabled ? styles.btnDisabled : null),
						disabled: disabled,
						onClick: function () { start("preview"); }
					}, "预览"),
					h("button", {
						key: "archive",
						type: "button",
						style: Object.assign({}, styles.btn, styles.btnDanger, state.archivePhase === "loading" || state.archivePhase === "purging" ? styles.btnDisabled : null),
						disabled: state.archivePhase === "loading" || state.archivePhase === "purging",
						onClick: function () { openArchive(); }
					}, "清理已归档"),
					h("button", {
						key: "apply",
						type: "button",
						style: Object.assign({}, styles.btnPrimary, disabled ? styles.btnDisabled : null),
						disabled: disabled,
						onClick: function () { start("apply"); }
					}, busy ? "处理中…" : "立即整理")
					]),
				h("div", { key: "body", style: bodyStyle }, [
					state.error ? h("div", { key: "error", style: Object.assign({}, styles.banner, { color: "var(--dsw-alias-state-error-primary)", borderColor: "var(--dsw-alias-state-error-primary)" }) }, state.error) : null,
					h("div", { key: "archive" }, renderArchive()),
					totals ? h("div", { key: "totals", style: styles.summary }, [
						h("span", { key: "t1", style: styles.chip }, "工作区 " + (result.workspaces ? result.workspaces.length : 0)),
						h("span", { key: "t2", style: styles.chip }, "会话 " + (totals.sessions || 0)),
						h("span", { key: "t3", style: styles.chip }, "移动 " + (totals.moved || 0) + " 个文件"),
						h("span", { key: "t4", style: styles.chip }, "改名 " + (totals.renamed || 0)),
						h("span", { key: "t5", style: styles.chip }, "跨工作区搬迁 " + (totals.migrated || 0)),
						h("span", { key: "t6", style: styles.chip }, "路径更新 " + (totals.rewritten || 0)),
						h("span", { key: "t7", style: styles.chip }, "进行中跳过 " + (totals.running || 0))
					]) : null,
					state.loading
						? h("div", { key: "loading", style: styles.empty }, "正在读取会话列表…")
						: null,
					!state.loading && !result
						? h("div", { key: "intro", style: styles.empty }, [
							h("div", { key: "a" }, "打开面板即自动整理一次；「预览」只看不改，「立即整理」重跑一次。"),
							h("div", { key: "b" }, "· 归属按会话日志里的写文件记录判定，归属不明的文件不动。"),
							h("div", { key: "c" }, "· 进行中的会话会跳过；文件是真实移动，工作区里不留任何符号链接。"),
							h("div", { key: "d" }, "· 会话里记录的旧路径会被自动改写到归档位置（会话底层改链，日志先备份到 ~/.dsh/.tidy-backup/），所以点开文件仍然正确。"),
							h("div", { key: "f" }, "· 会话改名后归档夹跟着改名；被 workspace mover 移到别的工作区后，归档夹跟着搬，路径引用同步更新。"),
							state.status && state.status.manifestDir
								? h("div", { key: "e", style: { marginTop: 8 } }, "整理记录：", h("span", { style: styles.cardPath }, state.status.manifestDir))
								: null
						])
						: null,
					result && result.workspaces
						? result.workspaces.map(function (group, index) {
							return h(WorkspaceCard, {
								key: group.workspace.workspaceId || String(index),
								group: group,
								expanded: expanded,
								toggle: toggle,
								onOpen: openPath
							});
						})
						: null
				])
			]);
		}


		//#region 工作区头部「整理」按钮 + 进度浮窗
		var TIDY_CSS = [
			'.dsh-tidy-head-btn{display:inline-flex;align-items:center;gap:4px;height:20px;padding:0 7px;margin-left:4px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1;cursor:pointer;white-space:nowrap}',
			'.dsh-tidy-head-btn:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
			'.dsh-tidy-head-btn[data-busy="1"]{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}',
			'.dsh-tidy-head-btn:disabled{cursor:default;opacity:.7}',
			'.dsh-tidy-card{position:fixed;left:18px;top:80px;width:max-content;min-width:230px;max-width:min(420px,calc(100vw - 32px));z-index:2147483000;box-sizing:border-box;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l2) 70%,transparent);border-radius:12px;background:color-mix(in srgb,var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1)) 72%,transparent);-webkit-backdrop-filter:blur(18px) saturate(1.25);backdrop-filter:blur(18px) saturate(1.25);color:var(--dsw-alias-label-primary);box-shadow:0 12px 32px rgba(0,0,0,.28);padding:12px 14px;font-size:12px;line-height:1.55;font-family:var(--dsw-font-sans,system-ui,-apple-system,sans-serif)}',
			'.dsh-tidy-card .tidy-title{margin:0;font-size:13px;font-weight:600;display:flex;align-items:center;gap:8px;white-space:nowrap}',
			'.dsh-tidy-card .tidy-x{margin-left:auto;border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:15px;line-height:1;padding:2px 5px;border-radius:4px}',
			'.dsh-tidy-card .tidy-x:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
			'.dsh-tidy-msg{margin-top:9px;color:var(--dsw-alias-label-secondary);min-height:18px;overflow-wrap:anywhere;white-space:normal}',
			'.dsh-tidy-bar{height:6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);overflow:hidden;margin-top:9px}',
			'.dsh-tidy-bar>i{display:block;height:100%;width:2%;border-radius:999px;background:var(--dsw-alias-brand-primary);transition:width .25s ease}',
			'.dsh-tidy-counts{margin-top:8px;color:var(--dsw-alias-label-secondary);display:flex;flex-wrap:wrap;gap:4px 12px;font-variant-numeric:tabular-nums}',
			'.dsh-tidy-actions{margin-top:10px;display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap}',
			'.dsh-tidy-actions button{font-size:12px;line-height:22px;padding:0 10px;border-radius:6px;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}',
			'.dsh-tidy-actions button.primary{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 16%,transparent);font-weight:600}',
			'.dsh-tidy-actions button.danger{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);background:transparent;font-weight:600}',
			'.swp{display:flex;flex-direction:column;gap:14px;width:100%;max-width:1120px;box-sizing:border-box;color:var(--dsw-alias-label-primary)}',
			'.swp-head{display:flex;flex-direction:column;align-items:flex-start;gap:8px}',
			'.swp-title{margin:0;font-size:16px;line-height:22px;font-weight:600;color:var(--dsw-alias-label-primary)}',
			'.swp-sub{font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-secondary)}',
			'.swp-tabs{display:inline-flex;align-items:center;gap:2px;max-width:100%;margin-top:4px;padding:3px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));border-radius:10px;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.04));box-sizing:border-box}',
			'.swp-tab{appearance:none;-webkit-appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;font-weight:500;line-height:20px;padding:6px 16px;border-radius:8px;cursor:pointer;white-space:nowrap;transition:background .15s ease,color .15s ease,box-shadow .15s ease}',
			'.swp-tab:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05))}',
			'.swp-tab[aria-selected="true"]{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary);font-weight:600;box-shadow:0 1px 3px rgba(0,0,0,.12)}',
			'.swp-tab[aria-selected="true"]:hover{background:var(--dsw-alias-bg-layer-1,#fff)}',
			'.swp-tab:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4176e6);outline-offset:1px}',
			'.swp-pane{padding:14px 16px 16px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));border-radius:14px;background:var(--dsw-alias-bg-layer-1,#fff);box-sizing:border-box}',
			'.swp-pane[hidden]{display:none!important}'
		].join("\n");

		function formatBytes(bytes) {
			var n = Number(bytes) || 0;
			if (n <= 0) return "0 B";
			var units = ["B", "KB", "MB", "GB", "TB"];
			var i = 0;
			var value = n;
			while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1; }
			return (i === 0 ? String(Math.round(value)) : value.toFixed(1)) + " " + units[i];
		}

		function ensureTidyCss() {
			if (document.querySelector('style[data-dsh-session-tidy]')) return;
			var el = document.createElement("style");
			el.setAttribute("data-dsh-session-tidy", "");
			el.textContent = TIDY_CSS;
			document.head.appendChild(el);
		}

		/** 找到侧边栏「工作区」那一行：返回行容器与行内第一个按钮（作为插入锚点）。 */
		function locateWorkspaceHeader() {
			var nodes = document.querySelectorAll("div,span,p,h2,h3");
			for (var i = 0; i < nodes.length; i += 1) {
				var el = nodes[i];
				if (el.childElementCount !== 0) continue;
				if (el.textContent.trim() !== "工作区") continue;
				var row = el.parentElement;
				for (var depth = 0; depth < 4 && row; depth += 1) {
					var tag = String(row.tag || "").toLowerCase();
					if (tag !== "button" && tag !== "a") {
						var anchor = row.querySelector("button");
						if (anchor && anchor !== el) return { row: row, anchor: anchor, label: el };
					}
					row = row.parentElement;
				}
			}
			return null;
		}

		function mountHeaderButton(call, onRun) {
			if (typeof document === "undefined" || !call) return;
			ensureTidyCss();
			var button = document.createElement("button");
			button.type = "button";
			button.className = "dsh-tidy-head-btn";
			button.title = "整理全部工作区的会话产物";
			button.addEventListener("click", function () { if (typeof onRun === "function") onRun(); });
			button.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 3.9c0-.5.4-.9.9-.9h3.2l1.3 1.6h6.7c.5 0 .9.4.9.9v6.6c0 .5-.4.9-.9.9H2.4a.9.9 0 0 1-.9-.9z"/><path d="M4.4 9.6h7.2"/><path d="M9.6 7.4 11.8 9.6l-2.2 2.2"/></svg><span>整理</span>';

			var place = function () {
				if (button.isConnected) return;
				var found = locateWorkspaceHeader();
				if (!found) return;
				if (found.anchor && found.anchor.parentElement === found.row) found.row.insertBefore(button, found.anchor);
				else found.row.appendChild(button);
			};
			place();
			var timer = 0;
			var observer = new MutationObserver(function () {
				if (timer) return;
				timer = window.setTimeout(function () { timer = 0; place(); }, 120);
			});
			observer.observe(document.body, { childList: true, subtree: true });
			return function () {
				observer.disconnect();
				if (timer) window.clearTimeout(timer);
				if (button.parentElement) button.parentElement.removeChild(button);
			};
		}

		function mountProgressCard(call) {
			if (typeof document === "undefined" || !call) return;
			ensureTidyCss();
			var card = document.createElement("div");
			card.className = "dsh-tidy-card";
			card.style.display = "none";
			card.innerHTML = '<div class="tidy-title">会话整理<button class="tidy-x" type="button" title="关闭">×</button></div>'
				+ '<div class="dsh-tidy-bar"><i></i></div>'
				+ '<div class="dsh-tidy-msg"></div>'
				+ '<div class="dsh-tidy-counts"></div>'
				+ '<div class="dsh-tidy-actions"></div>';
			document.body.appendChild(card);

			var barFill = card.querySelector(".dsh-tidy-bar > i");
			var msg = card.querySelector(".dsh-tidy-msg");
			var counts = card.querySelector(".dsh-tidy-counts");
			var actions = card.querySelector(".dsh-tidy-actions");
			var closeBtn = card.querySelector(".tidy-x");
			var pollTimer = 0;
			var closeTimer = 0;
			var busy = false;

			var setBar = function (percent) {
				var value = Math.max(2, Math.min(100, Number(percent) || 0));
				barFill.style.width = value + "%";
			};
			var setMsg = function (text) { msg.textContent = text || ""; };
			var setCounts = function (parts) {
				counts.innerHTML = "";
				(parts || []).forEach(function (part) {
					if (!part) return;
					var span = document.createElement("span");
					span.textContent = part;
					counts.appendChild(span);
				});
			};
			var setActions = function (list) {
				actions.innerHTML = "";
				(list || []).forEach(function (item, index) {
					var button = document.createElement("button");
					button.type = "button";
					button.textContent = item.label;
					if (item.tone) button.className = item.tone;
					button.addEventListener("click", item.onClick);
					actions.appendChild(button);
				});
			};
			// 浮窗贴在「整理」按钮右侧（放不下就放按钮下方），任何情况下都不压住按钮
			var place = function () {
				if (card.style.display === "none") return;
				var button = document.querySelector(".dsh-tidy-head-btn");
				var rect = button && button.getBoundingClientRect ? button.getBoundingClientRect() : null;
				var width = card.offsetWidth || 340;
				var height = card.offsetHeight || 150;
				var viewWidth = window.innerWidth || document.documentElement.clientWidth || 1280;
				var viewHeight = window.innerHeight || document.documentElement.clientHeight || 800;
				var gap = 10;
				var left;
				var top;
				if (rect && (rect.width > 0 || rect.height > 0)) {
					left = rect.right + gap;
					top = rect.top;
					if (left + width > viewWidth - 12) {
						left = viewWidth - width - 12;
						if (left < rect.right + gap) {
							left = Math.min(Math.max(12, rect.left), Math.max(12, viewWidth - width - 12));
							top = rect.bottom + gap;
						}
					}
				} else {
					left = viewWidth - width - 18;
					top = 18;
				}
				left = Math.max(12, Math.min(left, viewWidth - width - 12));
				top = Math.max(12, Math.min(top, viewHeight - height - 12));
				card.style.left = Math.round(left) + "px";
				card.style.top = Math.round(top) + "px";
			};
			var show = function () {
				card.style.display = "block";
				place();
			};
			var onViewportChange = function () { place(); };
			var listen = typeof window !== "undefined" && typeof window.addEventListener === "function";
			if (listen) {
				window.addEventListener("resize", onViewportChange);
				window.addEventListener("scroll", onViewportChange, true);
			}
			var hide = function () {
				card.style.display = "none";
				if (pollTimer) { window.clearInterval(pollTimer); pollTimer = 0; }
				if (closeTimer) { window.clearTimeout(closeTimer); closeTimer = 0; }
			};
			closeBtn.addEventListener("click", function () {
				busy = false;
				hide();
			});

			var poll = function () {
				place();
				call("tidy.progress", {}).then(function (p) {
					if (!p || p.active !== true) return;
					if (p.phase === "purge") {
						var total = p.total || 0;
						var index = p.index || 0;
						setBar(total > 0 ? (index / total) * 100 : 8);
						setMsg("正在清理已归档会话" + (total > 0 ? "：" + index + "/" + total : "") + (p.sessionTitle ? " · " + p.sessionTitle : ""));
						setCounts(["已释放 " + formatBytes(p.freedBytes || 0)]);
						return;
					}
					var wsTotal = p.workspaceTotal || 1;
					var wsDone = p.workspaceIndex || 0;
					var sessionFraction = p.sessionTotal > 0 ? Math.min(1, (p.sessionIndex || 0) / p.sessionTotal) : 0;
					setBar(((wsDone + sessionFraction) / wsTotal) * 100);
					setMsg(p.message || "正在整理…");
					setCounts([
						"工作区 " + Math.min(wsDone + 1, wsTotal) + "/" + wsTotal,
						"移动 " + (p.moved || 0),
						"改名 " + (p.renamed || 0),
						"跨区搬迁 " + (p.migrated || 0)
					]);
				}).catch(function () { /* 轮询失败忽略，下一次再试 */ });
			};
			var startPolling = function () {
				if (pollTimer) window.clearInterval(pollTimer);
				pollTimer = window.setInterval(poll, 350);
				poll();
			};
			var stopPolling = function () {
				if (pollTimer) { window.clearInterval(pollTimer); pollTimer = 0; }
			};

			var finish = function (message, autoClose) {
				busy = false;
				setBar(100);
				setActions([]);
				if (message) setMsg(message);
				if (autoClose === false) return;
				if (closeTimer) window.clearTimeout(closeTimer);
				closeTimer = window.setTimeout(hide, 1600);
			};
			var fail = function (err) {
				busy = false;
				stopPolling();
				setActions([{ label: "关闭", tone: "", onClick: hide }]);
				setMsg("失败：" + String((err && err.message) || err));
			};

			var purge = function (count) {
				setActions([]);
				setMsg("正在清理已归档会话…");
				setBar(2);
				startPolling();
				call("tidy.purgeArchived", { confirm: true }).then(function (res) {
					stopPolling();
					var deleted = res && res.deleted ? res.deleted.length : count;
					finish("已清理 " + deleted + " 个已归档会话，释放 " + formatBytes(res && res.freedBytes) + "。浮窗即将关闭");
				}).catch(fail);
			};

			var offerDeferred = function (deferred) {
				var names = deferred.slice(0, 3).map(function (item) { return item.title; }).join("、");
				var text = "还有 " + deferred.length + " 个会话正在运行，本次已跳过：" + names + (deferred.length > 3 ? " 等" : "") + "。等它跑完再点一次整理。";
				setMsg(text);
				setCounts([deferred.length + " 个未整理"]);
				setActions([{ label: "关闭", tone: "", onClick: hide }]);
				busy = false;
			};

			var run = function () {
				if (busy) return;
				busy = true;
				show();
				setBar(3);
				setMsg("正在整理全部工作区的会话产物…");
				setCounts([]);
				setActions([]);
				startPolling();
				var deferred = [];
				call("tidy.apply", {}).then(function (result) {
					stopPolling();
					var totals = (result && result.totals) || {};
					((result && result.workspaces) || []).forEach(function (group) {
						((group && group.rows) || []).forEach(function (row) {
							if (!row || row.status !== "skipped") return;
							if (!(row.running || row.childRunning)) return;
							deferred.push({ title: row.title || row.sessionId, running: true });
						});
					});
					setBar(100);
					var line = "整理完成：移动 " + (totals.moved || 0) + " 个文件 · 改名 " + (totals.renamed || 0) + " · 跨区搬迁 " + (totals.migrated || 0) + " · 路径更新 " + (totals.rewritten || 0) + " · 跳过进行中 " + (totals.running || 0);
					if (deferred.length > 0) line += "；" + deferred.length + " 个会话正在运行，未整理";
					if (((totals.moved || 0) + (totals.renamed || 0) + (totals.migrated || 0)) > 0) line += "；已整理的会话重新打开后，产物卡片才会指向新路径";
					setMsg(line);
					return call("tidy.archived", {});
				}).then(function (data) {
					var list = (data && data.sessions) || [];
					var bytes = data && data.totals ? data.totals.bytes : 0;
					if (list.length === 0) {
						if (deferred.length > 0) {
							offerDeferred(deferred);
							return;
						}
						finish("没有需要清理的归档会话。浮窗即将关闭");
						return;
					}
					setMsg("发现 " + list.length + " 个已归档会话，共占 " + formatBytes(bytes) + "，要删除它们吗？" + (deferred.length > 0 ? "（另有 " + deferred.length + " 个会话正在运行，未整理）" : ""));
					setCounts([list.length + " 个会话", formatBytes(bytes)]);
					var actions = [
						{ label: "跳过", tone: "", onClick: function () { if (deferred.length > 0) offerDeferred(deferred); else finish("已跳过清理。浮窗即将关闭"); } },
						{ label: "删除 " + list.length + " 个", tone: "danger", onClick: function () { purge(list.length); } }
					];
					setActions(actions);
					busy = false;
				}).catch(fail);
			};

			return {
				run: run,
				hide: hide,
				dispose: function () {
					hide();
					if (listen) {
						window.removeEventListener("resize", onViewportChange);
						window.removeEventListener("scroll", onViewportChange, true);
					}
					if (card.parentElement) card.parentElement.removeChild(card);
				}
			};
		}
		//#endregion

		// ---- 已并入的 dsh-workspace-mover 2.4.2 client（MIT，原封不动放进独立作用域）----
		function createMoverClient() {
			const React = require("react");

			const CHANNEL = "/workspace-mover";
			const STYLE_ID = "dsh-workspace-mover-style";

			const STRINGS = {
				zh: {
					hubTitle: "会话与工作区",
					hubSubtitle: "整理会话产物、修复消失的会话、给工作区改名，都在这里完成。",
					tidySection: "会话整理",
					hubUnavailable: "会话修复模块未能加载，请刷新页面或重启应用后重试。",
					confirmTitle: "跨工作区移动会话",
					target: "目标工作区",
					session: "会话",
					hint: "将物理搬移原始会话档案并改写归属，历史记录原样保留。",
					move: "移动",
					cancel: "取消",
					moving: "正在移动…",
					done: "✓ 已移动到「{title}」；若侧边栏未更新，请彻底退出并重启应用",
					reopenFailed: "迁移操作已结束，但当前对话未能重新连接。请彻底退出并重启应用；无需重复迁移。",
					rolledBack: "已自动回滚：{msg}",
					failed: "移动失败：{msg}",
					noTarget: "无法识别目标工作区（侧边栏结构变化？）",
					staleList: "工作区列表与侧边栏不一致，请重试",
					restartHint: "缓存失效失败：归属可能需要重启 Harness 后才刷新",
					rescueSection: "会话修复",
					rescueTitle: "会话修复",
					rescueShort: "扫描全部会话档案，找回在侧边栏里「消失」或没有分组的会话。",
					rescueDetail: "两种常见情况：\n\n① 路径失效 —— 会话原来所在的文件夹被移动、改名或删除，侧边栏里就看不到它了（文件其实还在）。选一个分组点「移入该分组」，完整历史会原样搬过去。\n\n② 未归组 —— 会话文件完好，只是还没归入任何工作区分组。点「归入分组」即可修好，文件不会移动。\n\n每次操作前都会自动备份，失败自动回滚。",
					scan: "重新扫描",
					scanning: "扫描中…",
					scannedN: "共 {n} 个会话档案",
					orphanedCaption: "找不到原文件夹的会话",
					unregCaption: "还没归入分组的会话",
					misfiledCaption: "挂错分组的会话",
					misfiledHelp: "这些会话的真实文件夹属于另一个分组，却被记在别的分组名下（常见于克隆式迁移工具或改名后重建分组）。点「归位」只修正归属记录，文件不动。",
					misfiledLabel: "挂错分组",
					homeBtn: "归位",
					homeAllBtn: "全部归位",
					homeAllDone: "✓ 已归位 {n} 个会话",
					homedMsg: "✓ 已归位到「{ws}」",
					mergeDeleteConfirm: "整组 {count} 个会话已迁入「{target}」，源分组「{title}」已空。删除这个空分组吗？",
					mergeDone: "已删除空分组「{title}」",
					groupMoveMenu: "整组迁移…",
					stalePath: "路径失效",
					ungroupedBadge: "未归组",
					unreadable: "无法读取",
					unsupportedFormat: "当前格式不受支持",
					layoutUnknown: "存储布局未知",
					corruptData: "档案数据损坏或无法解析",
					ghostsTitle: "名单里有、但文件已不在的记录",
					ghostsHelp: "侧边栏的分组名单里记着这些会话，但对应的记录文件已经不在磁盘上（通常是被手动删除的）。一般不影响使用；重启 Harness 后通常会自动清理。",
					helpPath: "会话原来的文件夹被移动、改名或删除，所以侧边栏看不到它。选择一个分组，历史会原样迁移过去，会话 ID 保持不变。",
					helpUnreg: "会话文件完好，只是还没有归属到任何工作区分组。点击按钮即可归入匹配的分组，文件不会移动。",
					pickTarget: "请先在下拉框选择要移入的分组",
					idUnresolved: "无法识别要移动的会话（侧边栏结构或标题有变化），已取消本次移动。请刷新页面后重试。",
					idUnresolvedPartial: "有 {n} 行无法识别，将被跳过——本次只移动能确认身份的会话。",
					batchTooMany: "单次最多移动 {max} 个会话（本次 {n} 个）",
					dragPayloadBad: "无法读取拖拽内容（宿主版本变化？），已取消本次移动",
					relinkBtn: "移入该分组",
					attachBtn: "归入分组",
					relinked: "✓ 已迁入「{title}」，历史原样保留",
					attachedMsg: "✓ 已归入「{ws}」",
					selfHealed: "✓ 它本来就属于这个分组，已自动补好归属记录",
					allClear: "一切正常，没有需要修复的会话。",
					allWorkspaces: "选择要移入的分组…",
					historySection: "最近移动",
					historyHelp: "这里记录最近的跨工作区移动。点「撤回」会把会话移回原来的分组；撤回也会自动备份，失败不会丢数据。",
					undoBtn: "撤回",
					undoConfirm: "确定把这个会话移回原来的分组吗？",
					undone: "✓ 已撤回移动",
					historyEmpty: "还没有移动记录。",
					unnamedSession: "未命名会话",
					wsSection: "工作区体检",
					wsHelp: "「路径失效」表示这个分组登记的文件夹已经在磁盘上被移动、改名或删除——它名下的会话也因此从侧边栏消失。在新路径栏填入文件夹现在的位置并点「搬家」：工作区原地改指向，名下全部会话连同仍留在旧位置的失联散件一起原样搬过去；每一步都先备份、失败自动回滚。中途被打断也不必重来：空闲后用同样的新路径再跑一次，向导只处理剩余部分。",
					wsBadges: "路径失效",
					wsMemberLine: "{n} 个会话记账在此",
					wsNewPathPh: "新路径：文件夹现在所在的完整路径",
					wizardBtn: "搬家",
					wsNeedPath: "请先在右侧输入框填写新的文件夹路径",
					wizardConfirm: "把「{title}」搬到这里吗？\n\n{from}\n→ {to}\n\n将原样迁移 {count} 个会话（ID 与历史不变），全程有备份保护。",
					wizardDone: "✓ 「{title}」已搬家，{n} 个会话已就位",
					wizardSkippedTail: "；另有 {n} 个本次跳过（运行中或异常），稍后用同样操作可续跑",
					batchConfirmTitle: "批量移动会话",
					batchHint: "将把 {count} 个会话真迁移到目标工作区；每个会话独立备份，失败自动回滚且不影响其余。",
					batchMove: "全部移动",
			batchDone: "✓ 成功 {n} 个",
			batchFailTail: "；{n} 个未移动（详见结果）",
			batchEntryTitle: "批量移动 {n} 个会话",
			batchUndoPartial: "；{n} 个未能撤回（可重试）",
					pickHint: "已选 {n} 个会话 · Ctrl+点击行可多选 · 拖到目标工作区标题行批量移动 · Esc 清空",
					pickCleared: "已清空多选",
					groupMoveTitle: "把「{title}」的会话移到…",
					groupMoveHint: "整组会话将真迁移到目标分组；运行中的会话会被跳过并在结果中说明。",
					groupMoveEmpty: "这个分组下没有可移动的会话。",
					openFolderMenu: "打开文件夹",
					archivedCaption: "已归档的会话",
					archivedHelp: "这些会话被官方「归档」后从侧边栏消失，但文件和分组归属都还在。点「恢复」回到原来的分组，或选「恢复到…」换一个分组；恢复不会动文件。",
					archiveTruncated: "注意：扫描只解析了最新 {parsed} / {total} 个会话档案，较旧的归档会话可能不在此列表中。",
					restoreBtn: "恢复",
					restoreToBtn: "恢复到…",
					restorePickTitle: "把「{title}」恢复到…",
					restoreDone: "✓ 已恢复到「{ws}」",
					ownerGoneBadge: "原分组已删除",
					emptyWsCaption: "空分组",
					emptyWsHelp: "这些分组名下一个会话都没有（归档的、名单里的幽灵记录都算成员，绝不会误报）。删除只移除分组登记，不影响任何会话。",
					emptyWsDelete: "删除",
					emptyWsDeleteAll: "全部删除",
					emptyWsConfirmOne: "删除空分组「{title}」？\n\n{path}\n\n只移除分组登记，不影响任何会话。",
					emptyWsConfirmAll: "删除全部 {n} 个空分组？\n\n只移除分组登记，不影响任何会话。",
					emptyWsDone: "✓ 已删除 {n} 个空分组",
					emptyWsStale: "「{title}」刚刚有了新成员，已跳过",
					deleteBtn: "删除",
					deleteConfirm: "把「{title}」移入回收站？\n\n回收站里的会话随时可以还原或彻底删除。",
					deletedMsg: "✓ 已移入回收站",
					trashCaption: "回收站",
					trashHelp: "被删除的会话完整保留在这里（文件、标题、归属信息），可还原到原位置或任意其他分组；只有「彻底删除」才会真正清掉磁盘文件。",
					purgeBtn: "彻底删除",
					purgeConfirm: "彻底删除「{title}」？此操作不可撤销。",
					purgeAllBtn: "清空回收站",
					purgeAllConfirm: "彻底删除回收站里的全部 {n} 个会话？此操作不可撤销。",
					purgedMsg: "✓ 已彻底删除 {n} 项",
					purgeBackupsToo: "这个会话还有 {n} 份迁移备份。一并删除吗？\n\n（会话已不存在，这些备份不会再被用到；保留则可在备份列表里单独恢复或清理。）",
					purgeBackupsDone: "（含 {n} 份备份）",
					backupsCaption: "备份",
					backupsHelp: "这里列出迁移恢复快照。相同会话内容只保留一份物理快照，但每次迁移仍会记录历史；可恢复到原位置或任意其他分组。",
					backupMeta: "{n} 个快照 · {size} · {range}",
					backupDeleteBtn: "删除备份",
					backupDeleteConfirm: "删除「{title}」的 {n} 份备份？删除后无法再从备份恢复。",
					backupDeletedMsg: "✓ 已删除 {n} 份备份",
					backupClearAllBtn: "一键清除备份",
					backupClearAllConfirm: "清除全部迁移备份？\n\n共 {g} 组会话、{n} 份快照（约 {size}）。清除后无法再从这些备份恢复；现有会话、工作区文件与整理记录不受影响。",
					backupClearedMsg: "✓ 已清除 {n} 份备份，释放 {size}",
					backupClearPartial: "✓ 已清除 {n} 份备份（{f} 份失败），释放 {size}",
					backupOrphanBadge: "孤儿",
					backupOrphanHelp: "这个会话的档案已经不存在了（通常是被彻底删除）。这些备份不会被任何操作再引用，可以安全清理。",
					backupOrphanSummary: "孤儿备份：{n} 组 · {size}（会话已不存在）",
					backupOrphanCleanup: "清理孤儿备份",
					backupOrphanConfirm: "删除 {n} 组孤儿备份（{size}）？这些会话已不存在，删除后无法从备份恢复。",
					backupOrphanPartial: "✓ 已删除 {n} 份，{f} 组失败（可重试）",
					residentRefuse: "该会话当前没有焦点也可能仍驻留在 Harness 内存中（归档只隐藏，不会卸载）。DSH 0.1.5 没有公开的按 ID 卸载接口，请重启 Harness 释放常驻会话后再删除。",
					sessionBusy: "该会话正在处理中（可能有迁移 / 还原 / 删除操作尚未完成），请稍后再试。",
					contextStale: "插件上下文已失效（客户端热重载导致）。请刷新页面（或重启应用）后重试，功能会自动恢复。",
					recoveryNote: "检测到 {n} 条自动回滚也失败的记录，需人工确认：会话文件与备份均保留在原处，未丢失。请勿手动清理 pluginData 目录，查看 recovery.json 或联系开发者处理。",
					doctorBtn: "自检",
					doctorChecking: "自检中…",
					doctorSummary: "自检完成：{pass} 通过 · {warn} 警告 · {fail} 失败",
					doctorHostRegistry: "工作区注册表服务",
					doctorHostPersistence: "会话持久化服务",
					doctorHostProjection: "投影缓存",
					doctorHostArchive: "归档通道",
					doctorHostAgents: "Agents 服务",
					doctorHostApproval: "审批接缝",
					doctorAgentTools: "Agent 工具",
					doctorDataRecycle: "回收站",
					doctorDataBackups: "备份目录",
					doctorDataHistory: "移动历史",
					doctorDataTasks: "任务记录",
					doctorDataMigrations: "迁移队列",
					doctorRecovery: "恢复记录",
					doctorDataLayout: "存储布局",
					doctorStorageAdapter: "存储适配器",
					adapterFilesystemFallback: "当前 DSH 未提供原始档案路径接口，使用文件路径适配器；存储布局自检通过后可迁移。",
					adapterOfficialHandle: "官方会话接口可用，但未提供原始档案路径，当前无法迁移档案目录。",
					adapterUnavailable: "当前持久化服务缺少可用接口。",
					doctorWorkspaces: "工作区路径",
					repairAllBtn: "一键修复",
					repairAllDone: "✓ 已修复 {n} · 跳过 {s} · 失败 {f}",
					skipNeedsTarget: "需选择目标分组",
					filterPh: "筛选：标题 / 会话 ID / 路径…",
					tasksCaption: "迁移任务",
					tasksHelp: "批量迁移的持久化记录：完成 / 失败逐项可查。失败项可一键重试——按会话当前位置重新迁移，不会用记录里的旧路径；清除记录不影响已迁移的会话。",
					queueCaption: "等待迁移",
					queueHelp: "运行中或仍驻留内存的会话暂不移动。停止生成后，若仍驻留，需等待会话卸载或重启；队列随后自动重试，失败项可重试或取消。",
					queueRetryBtn: "重试",
					queueRetryAllBtn: "重试全部失败项",
					queueCancelBtn: "取消",
					queueRetryDone: "✓ 已重新尝试迁移",
					queueRetryAllDone: "✓ 已逐项重试 {n} 个失败任务",
					queueCancelled: "✓ 已取消迁移任务",
					queuedMove: "已排队：等待会话停止运行并释放驻留写入句柄；可能需要重启 DSH",
					batchQueuedTail: "；{n} 个会话已排队等待安全迁移",
					previewStatus: "预览状态",
					previewSource: "来源",
					previewTarget: "目标路径",
					previewBackup: "本次新增备份",
					previewBackupReused: "复用已有快照，不新增磁盘占用",
					previewBackupHelp: "迁移前保存恢复快照，用于失败回滚和备份恢复；相同会话内容会复用已有快照，主档案仍只移动一份。",
					previewSameWorkspace: "会话已在目标工作区，无需移动。",
					previewSelfHeal: "档案已在目标工作区，将补齐归属记录。",
					previewRunning: "会话正在运行。确认后将停止当前任务，保存记录并迁移；取消则继续当前任务。",
					stopAndMove: "停止任务并迁移",
					lifecycleUnavailable: "此会话尚未接入即时迁移，请彻底重启 DSH 后重试。",
					previewNoPhysicalPath: "当前 DSH 未提供原始档案路径，无法迁移档案目录。",
					previewSourceMissing: "来源会话档案缺失或无法读取。",
					previewCollision: "目标工作区已有同 ID 档案，已阻止覆盖。",
					previewGenerations: "发现多个格式代际，选择 v{n} 并保留旧文件。",
					previewDescendants: "已选择 {n} 个后代会话。",
					forkMode: "分支范围",
					forkCurrentOnly: "仅当前会话",
					forkIncludeDescendants: "包含所有后代分支",
					forkHint: "默认只迁移当前会话；选择后代分支会逐项迁移并独立记录结果。",
					previewWarning: "提示",
					previewSafe: "可安全移动",
					previewQueued: "无法立即迁移，请重启后重试",
					previewBlocked: "当前不可移动",
					previewWarningState: "需要确认",
					taskRetryBtn: "重试失败项",
					taskRetryDone: "✓ 重试完成：成功 {n} · 失败 {f}",
					taskForgetBtn: "清除记录",
					taskForgetConfirm: "清除这条任务记录？（不影响已迁移的会话）",
					taskForgottenMsg: "✓ 已清除记录",
					dataSummary: "数据保护：回收站 {r} 项（{rSize}）· 备份 {b} 份（{bSize}）",
					dataCleanupBtn: "清理 30 天前的数据",
					dataCleanupConfirm: "将清理 {r} 个回收站条目和 {b} 份备份（删除于 30 天前），释放 {size}。继续？",
					dataCleanedMsg: "✓ 已清理 {r} 个回收站条目、{b} 份备份，释放 {size}",
					renameSection: "工作区改名",
					renameHelp: "安全改名或移动工作区文件夹：自动更新注册表、会话档案与文件卡片里的路径。",
					renameWorkspace: "工作区",
					renameName: "新文件夹名称",
					renameNamePh: "例如 02 我的工作区",
					renameParent: "新父目录（可选）",
					renameParentPh: "留空表示只改文件夹名；填绝对路径可移到新父目录",
					renameCurrent: "当前路径",
					renameTarget: "新路径",
					renameSessions: "受影响会话",
					renamePreview: "预检",
					renameApply: "改名并迁移",
					renameConfirm: "将把「{title}」改名为：\n{from}\n→ {to}\n受影响会话 {n} 个。改名期间这些会话必须全部关闭。继续？",
					renameBusy: "处理中…",
					renameDone: "✓ 已改名：{path}",
					renameBlocked: "有 {n} 个会话仍驻留内存或档案缺失，已停止；请关闭这些会话或重启 DSH。",
					renameWarnings: "完成但有警告：",
					renameMissing: "有 {n} 个会话引用的文件已不存在（改名后仍会打不开）",
					renameNoWorkspaces: "暂无工作区",
					renameOpenNote: "改名期间工作区必须没有打开或运行的会话。"
				},
				en: {
					hubTitle: "Sessions & workspaces",
					hubSubtitle: "Tidy session outputs, recover missing sessions, and rename workspaces — all in one panel.",
					tidySection: "Tidy sessions",
					hubUnavailable: "Session repair could not be loaded. Refresh the page or restart the app and try again.",
					confirmTitle: "Move session across workspaces",
					target: "Target workspace",
					session: "Session",
					hint: "Physically relocates the original session archive and updates its workspace; history stays intact.",
					move: "Move",
					cancel: "Cancel",
					moving: "Moving…",
					done: "✓ Moved to \"{title}\"; fully quit and restart the app if the sidebar does not update",
					reopenFailed: "The migration operation has finished, but the conversation could not reconnect. Fully quit and restart the app; do not repeat the move.",
					rolledBack: "Rolled back automatically: {msg}",
					failed: "Move failed: {msg}",
					noTarget: "Cannot resolve target workspace (sidebar layout changed?)",
					staleList: "Workspace list out of sync with the sidebar; try again",
					restartHint: "Cache invalidation failed: grouping may need a harness restart",
					rescueSection: "Session Repair",
					rescueTitle: "Session Repair",
					rescueShort: "Scan all session archives and recover conversations that vanished from the sidebar or lack a group.",
					rescueDetail: "Two common cases:\n\n① Stale path — the folder a session lived in was moved, renamed or deleted, so the sidebar can no longer show it (the file is still there). Pick a group and click \"Move there\"; the full history travels over with its ID intact.\n\n② Ungrouped — the session file is fine but belongs to no workspace group. One click files it into the matching group without touching any file.\n\nEvery operation is backed up first and rolled back automatically on failure.",
					scan: "Rescan",
					scanning: "Scanning…",
					scannedN: "{n} session archives",
					orphanedCaption: "Sessions whose original folder is gone",
					unregCaption: "Sessions not in any group yet",
					misfiledCaption: "Sessions filed under the wrong group",
					misfiledHelp: "These sessions live in a folder that belongs to another group but are recorded elsewhere (common with clone-style movers or groups recreated after a folder rename). \"Home\" only fixes the bookkeeping; files are not touched.",
					misfiledLabel: "Misfiled",
					homeBtn: "Home",
					homeAllBtn: "Home all",
					homeAllDone: "✓ {n} sessions homed",
					homedMsg: "✓ Homed to \"{ws}\"",
					mergeDeleteConfirm: "{count} sessions moved to \"{target}\" and the source group \"{title}\" is now empty. Delete this empty group?",
					mergeDone: "Deleted empty group \"{title}\"",
					groupMoveMenu: "Move whole group…",
					stalePath: "Stale path",
					ungroupedBadge: "Ungrouped",
					unreadable: "Unreadable",
					unsupportedFormat: "Unsupported format",
					layoutUnknown: "Unknown storage layout",
					corruptData: "Archive data is damaged or cannot be parsed",
					ghostsTitle: "Listed in groups but missing on disk",
					ghostsHelp: "These sessions are still recorded in group rosters, but their files are gone from disk (usually deleted by hand). Harmless in general; a harness restart normally cleans them up.",
					helpPath: "The folder this session lived in was moved, renamed or deleted, so the sidebar cannot show it. Pick a group — history moves over as-is and the session ID stays the same.",
					helpUnreg: "The session file is fine but no workspace claims it yet. Click to file it into the matching group; files are not moved.",
					pickTarget: "Pick a target group in the dropdown first",
					idUnresolved: "Could not identify the session to move (sidebar structure or titles changed); this move was cancelled. Refresh the page and try again.",
					idUnresolvedPartial: "{n} row(s) could not be identified and will be skipped — this move only carries the sessions whose identity was confirmed.",
					batchTooMany: "At most {max} sessions per move (this one had {n})",
					dragPayloadBad: "Could not read the dragged content (host version change?); this move was cancelled",
					relinkBtn: "Move there",
					attachBtn: "File into group",
					relinked: "✓ Moved into \"{title}\"; history preserved as-is",
					attachedMsg: "✓ Filed under \"{ws}\"",
					selfHealed: "✓ It already belonged to this group; its accounting was repaired automatically",
					allClear: "All good — nothing to repair.",
					allWorkspaces: "Pick a group to move into…",
					historySection: "Recent moves",
					historyHelp: "These are recent cross-workspace moves. Undo sends a session back to its original group and uses the same backup and rollback protection.",
					undoBtn: "Undo",
					undoConfirm: "Send this session back to its original group?",
					undone: "✓ Move undone",
					historyEmpty: "No move history yet.",
					unnamedSession: "Untitled session",
					wsSection: "Workspace health",
					wsHelp: "\"Missing folder\" means the directory this group points to was moved, renamed or deleted on disk — which is also why its sessions vanished from the sidebar. Type the folder's current location and press \"Move home\": the workspace is re-pointed in place and every session under it — including stranded ones still at the old path — travels over intact. Each step backs up first and rolls back automatically. If the run is ever interrupted, simply run it again with the same new path; the wizard picks up only what remains.",
					wsBadges: "Missing folder",
					wsMemberLine: "{n} sessions accounted here",
					wsNewPathPh: "New path: full path of the folder's current location",
					wizardBtn: "Move home",
					wsNeedPath: "Type the new folder path into the input first",
					wizardConfirm: "Move \"{title}\" here?\n\n{from}\n→ {to}\n\n{count} sessions will be migrated as-is (IDs and history unchanged), with backup protection throughout.",
					wizardDone: "✓ \"{title}\" moved home — {n} sessions in place",
					wizardSkippedTail: "; {n} skipped this run (running or unusual) — repeat later with the same inputs to finish",
					batchConfirmTitle: "Move sessions in bulk",
					batchHint: "{count} sessions will be truly moved to the target workspace; each is backed up independently and failures roll back without touching the rest.",
					batchMove: "Move all",
			batchDone: "✓ {n} moved",
			batchFailTail: "; {n} not moved (see results)",
			batchEntryTitle: "{n} sessions (batch move)",
			batchUndoPartial: "; {n} not undone (retry available)",
					pickHint: "{n} sessions picked · Ctrl+click rows to multi-select · drag onto a workspace header to move in bulk · Esc to clear",
					pickCleared: "Selection cleared",
					groupMoveTitle: "Move sessions of \"{title}\" to…",
					groupMoveHint: "The whole group will be truly moved to the target; running sessions are skipped and noted in the result.",
					groupMoveEmpty: "No movable sessions in this group.",
					openFolderMenu: "Open folder",
					archivedCaption: "Archived sessions",
					archivedHelp: "These sessions were hidden by the official \"archive\" action, but their files and group membership are intact. \"Restore\" sends them back to the original group, or \"Restore to…\" picks another one; restoring never touches files.",
					archiveTruncated: "Note: the scan parsed only the newest {parsed} of {total} session archives, so older archived sessions may be missing from this list.",
					restoreBtn: "Restore",
					restoreToBtn: "Restore to…",
					restorePickTitle: "Restore \"{title}\" to…",
					restoreDone: "✓ Restored to \"{ws}\"",
					ownerGoneBadge: "Original group deleted",
					emptyWsCaption: "Empty groups",
					emptyWsHelp: "These groups hold no sessions at all (archived ones and ghost roster entries count as members, so this never misreports). Deleting only removes the group registration; no session is touched.",
					emptyWsDelete: "Delete",
					emptyWsDeleteAll: "Delete all",
					emptyWsConfirmOne: "Delete empty group \"{title}\"?\n\n{path}\n\nOnly the group registration is removed; no session is touched.",
					emptyWsConfirmAll: "Delete all {n} empty groups?\n\nOnly the group registration is removed; no session is touched.",
					emptyWsDone: "✓ Deleted {n} empty group(s)",
					emptyWsStale: "\"{title}\" gained members just now; skipped",
					deleteBtn: "Delete",
					deleteConfirm: "Move \"{title}\" to the recycle bin?\n\nTrashed sessions can be restored or purged at any time.",
					deletedMsg: "✓ Moved to the recycle bin",
					trashCaption: "Recycle bin",
					trashHelp: "Deleted sessions are kept here whole (files, title, membership). Restore them to the original spot or any other group; only \"Purge\" actually deletes files from disk.",
					purgeBtn: "Purge",
					purgeConfirm: "Purge \"{title}\"? This cannot be undone.",
					purgeAllBtn: "Empty recycle bin",
					purgeAllConfirm: "Purge all {n} sessions in the recycle bin? This cannot be undone.",
					purgedMsg: "✓ Purged {n} item(s)",
					purgeBackupsToo: "This session still has {n} migration backup copy(ies). Delete them too?\n\n(The session no longer exists, so those backups will not be used again; keeping them lets you restore or clean them separately from the backup list.)",
					purgeBackupsDone: " (including {n} backup copy(ies))",
					backupsCaption: "Backups",
					backupsHelp: "Migration recovery snapshots are listed here. Identical session content keeps one physical snapshot while every move remains in history; restore to the original location or any other group.",
					backupMeta: "{n} snapshots · {size} · {range}",
					backupDeleteBtn: "Delete backups",
					backupDeleteConfirm: "Delete the {n} backup copies of \"{title}\"? They cannot be restored from afterwards.",
					backupDeletedMsg: "✓ Deleted {n} backup copy(ies)",
					backupClearAllBtn: "Clear all backups",
					backupClearAllConfirm: "Clear all migration backups?\n\n{g} session group(s), {n} snapshot(s) ({size}). Once cleared, sessions cannot be restored from these backups; existing sessions, workspace files and tidy records are unaffected.",
					backupClearedMsg: "✓ Cleared {n} backup copy(ies), freed {size}",
					backupClearPartial: "✓ Cleared {n} backup copy(ies) ({f} failed), freed {size}",
					backupOrphanBadge: "Orphan",
					backupOrphanHelp: "This session's archive no longer exists (usually purged). These backups are no longer referenced by any operation and can be cleaned safely.",
					backupOrphanSummary: "Orphan backups: {n} group(s) · {size} (session no longer exists)",
					backupOrphanCleanup: "Clean orphan backups",
					backupOrphanConfirm: "Delete {n} orphan backup group(s) ({size})? Those sessions no longer exist, so they cannot be restored from these backups afterwards.",
					backupOrphanPartial: "✓ Deleted {n}; {f} group(s) failed (retry available)",
					residentRefuse: "This session may remain resident in harness memory even when it is not focused (archiving hides it but does not unload it). DSH 0.1.5 exposes no public unload-by-ID API; restart the harness to release it, then delete it again.",
					sessionBusy: "This session is busy: a move / restore / delete is still in flight. Try again in a moment.",
					contextStale: "The plugin context went stale (client-side hot reload). Refresh the page (or restart the app) and the features will work again.",
					recoveryNote: "{n} record(s) need manual recovery: automatic rollback also failed. Session files and backups are all kept in place — nothing was lost. Do not clean the pluginData directory by hand; inspect recovery.json or contact the developer.",
					doctorBtn: "Doctor",
					doctorChecking: "Running checks…",
					doctorSummary: "Doctor finished: {pass} pass · {warn} warn · {fail} fail",
					doctorHostRegistry: "Workspace registry service",
					doctorHostPersistence: "Session persistence service",
					doctorHostProjection: "Projection cache",
					doctorHostArchive: "Archive channel",
					doctorHostAgents: "Agents service",
					doctorHostApproval: "Approval seam",
					doctorAgentTools: "Agent tools",
					doctorDataRecycle: "Recycle bin",
					doctorDataBackups: "Backups",
					doctorDataHistory: "Move history",
					doctorDataTasks: "Task records",
					doctorDataMigrations: "Migration queue",
					doctorRecovery: "Recovery records",
					doctorDataLayout: "Storage layout",
					doctorStorageAdapter: "Storage adapter",
					adapterFilesystemFallback: "This DSH build has no public raw archive path API. The filesystem adapter is active; migration is available when the storage layout check passes.",
					adapterOfficialHandle: "Official session APIs are available without a raw archive path; archive directory migration is unavailable.",
					adapterUnavailable: "The persistence provider does not expose enough usable APIs.",
					doctorWorkspaces: "Workspace paths",
					repairAllBtn: "Fix all",
					repairAllDone: "✓ Fixed {n} · skipped {s} · failed {f}",
					skipNeedsTarget: "needs a target group",
					filterPh: "Filter: title / session id / path…",
					tasksCaption: "Move tasks",
					tasksHelp: "Persistent records of bulk moves: every done / failed item is inspectable. Failed items can be retried in one click — retried from where each session currently lives, never from a stale recorded path; clearing a record never touches moved sessions.",
					queueCaption: "Waiting migrations",
					queueHelp: "Running or resident sessions wait. Once generation stops, a resident writer still needs session unloading or a DSH restart. The queue then retries automatically; failed items can be retried or cancelled.",
					queueRetryBtn: "Retry",
					queueRetryAllBtn: "Retry all failed",
					queueCancelBtn: "Cancel",
					queueRetryDone: "✓ Migration retried",
					queueRetryAllDone: "✓ Retried {n} failed migration(s) independently",
					queueCancelled: "✓ Migration cancelled",
					queuedMove: "Queued: waiting for idle and writer release; a DSH restart may be required",
					batchQueuedTail: "; {n} session(s) queued for safe migration",
					previewStatus: "Preview status",
					previewSource: "Source",
					previewTarget: "Target path",
					previewBackup: "New backup bytes",
					previewBackupReused: "Reusing an existing snapshot; no new disk space",
					previewBackupHelp: "A recovery snapshot is saved before migration for rollback and restoration. Identical session content reuses an existing snapshot while the primary archive still moves only once.",
					previewSameWorkspace: "The session is already in the target workspace; no move is needed.",
					previewSelfHeal: "The archive is already in the target workspace; its membership will be repaired.",
					previewRunning: "The session is running. Confirm to stop the task, save its history and move; cancel to keep it running.",
					stopAndMove: "Stop task and move",
					lifecycleUnavailable: "Immediate migration is unavailable for this session. Fully restart DSH and retry.",
					previewNoPhysicalPath: "This DSH build exposes no raw archive path; archive directory migration is unavailable.",
					previewSourceMissing: "The source session archive is missing or unreadable.",
					previewCollision: "The target already contains an archive with this ID; overwriting is blocked.",
					previewGenerations: "Multiple format generations found; v{n} is selected and older files are preserved.",
					previewDescendants: "{n} descendant sessions selected.",
					forkMode: "Fork scope",
					forkCurrentOnly: "Current session only",
					forkIncludeDescendants: "Include descendants",
					forkHint: "Only the current session moves by default. Descendants are migrated independently and reported one by one.",
					previewWarning: "Note",
					previewSafe: "Safe to move",
					previewQueued: "Immediate migration unavailable; restart and retry",
					previewBlocked: "Cannot move now",
					previewWarningState: "Review before moving",
					taskRetryBtn: "Retry failed",
					taskRetryDone: "✓ Retry finished: {n} succeeded · {f} failed",
					taskForgetBtn: "Clear record",
					taskForgetConfirm: "Clear this task record? (moved sessions are not touched)",
					taskForgottenMsg: "✓ Record cleared",
					dataSummary: "Data protection: recycle bin {r} items ({rSize}) · backups {b} copies ({bSize})",
					dataCleanupBtn: "Clean data older than 30 days",
					dataCleanupConfirm: "This will purge {r} recycle entries and {b} backups (older than 30 days), freeing {size}. Continue?",
					dataCleanedMsg: "✓ Purged {r} recycle entries and {b} backups, freed {size}",
					renameSection: "Rename workspace",
					renameHelp: "Safely rename or move a workspace folder; registry, session archives and file-card paths are updated together.",
					renameWorkspace: "Workspace",
					renameName: "New folder name",
					renameNamePh: "e.g. 02 My Workspace",
					renameParent: "New parent folder (optional)",
					renameParentPh: "Leave blank to rename in place; enter an absolute path to move it",
					renameCurrent: "Current path",
					renameTarget: "New path",
					renameSessions: "Affected sessions",
					renamePreview: "Preview",
					renameApply: "Rename and migrate",
					renameConfirm: "Rename \"{title}\" to:\n{from}\n→ {to}\n{n} session(s) are affected. All of them must be closed. Continue?",
					renameBusy: "Working…",
					renameDone: "✓ Renamed: {path}",
					renameBlocked: "{n} session(s) are still resident or missing an archive; stopped. Close them or restart DSH.",
					renameWarnings: "Finished with warnings:",
					renameMissing: "{n} referenced file(s) are missing and will still fail to open after the rename",
					renameNoWorkspaces: "No workspaces",
					renameOpenNote: "No session in this workspace may be open or running during the rename."
				}
			};
			const lang = (navigator.language || "en").toLowerCase().startsWith("zh") ? "zh" : "en";
			// 词条漂移防护：新增文案只补一种语言时，缺失的那一侧会静默回退成 key
			//（界面上直接显示 idUnresolved 这样的标识符）。启动时对账一次并告警。
			(() => {
				const keysOf = (l) => new Set(Object.keys(STRINGS[l] ?? {}));
				const zhKeys = keysOf("zh");
				const enKeys = keysOf("en");
				const onlyZh = [...zhKeys].filter((k) => !enKeys.has(k));
				const onlyEn = [...enKeys].filter((k) => !zhKeys.has(k));
				if (onlyZh.length || onlyEn.length) {
					console.warn("[workspace-mover] i18n key drift — missing in en:", onlyZh, "missing in zh:", onlyEn);
				}
			})();
			const t = (key, vars) => {
				let s = STRINGS[lang][key] ?? key;
				for (const [k, v] of Object.entries(vars ?? {})) s = s.replaceAll(`{${k}}`, String(v));
				return s;
			};
			// 桌面版热重载后旧 fiber 上的服务访问会抛 cordis 的 "inactive context"——
			// 换成可操作的提示文案，而不是让用户面对内部术语。
			const errMsg = (err) => {
				const raw = String(err?.message ?? err);
				return /inactive context/.test(raw) ? t("contextStale") : raw;
			};
			const diagnosticText = (raw) => {
				const text = String(raw ?? "");
				const keys = {
					'official session handles are available only for metadata; physical JSONL path adapter is active': 'adapterFilesystemFallback',
					'public raw-byte path API is unavailable; physical JSONL path adapter is active': 'adapterFilesystemFallback',
					'provider exposes public list/stat/open APIs but no public raw-byte path; physical moves are unavailable': 'adapterOfficialHandle',
					'provider does not expose enough public persistence APIs': 'adapterUnavailable',
					'physical move uses the JSONL path fallback; official raw-byte path API is unavailable': 'adapterFilesystemFallback',
					'session is currently running and will wait for idle': 'previewRunning',
					'session is running; moving requires explicit stop confirmation': 'previewRunning',
					'provider exposes public handles but no physical raw-byte path; this version cannot relocate the archive directory': 'previewNoPhysicalPath',
					'source session archive is missing or unreadable': 'previewSourceMissing',
					'target workspace already contains an archive with this session id': 'previewCollision',
					'session already belongs to the target workspace': 'previewSameWorkspace',
					'session archive is already at target; workspace membership will be repaired': 'previewSelfHeal'
				};
				if (keys[text]) return t(keys[text]);
				const generations = /^multiple generations found; v(\d+) is selected and older files are preserved$/.exec(text);
				if (generations) return t('previewGenerations', { n: generations[1] });
				const descendants = /^(\d+) descendant session\(s\) selected$/.exec(text);
				if (descendants) return t('previewDescendants', { n: descendants[1] });
				return text;
			};

			function ensureStyle() {
				if (document.getElementById(STYLE_ID)) return;
				const style = document.createElement("style");
				style.id = STYLE_ID;
				// 全部颜色走宿主 dsw 设计令牌（定义在 body 上、随设置里的外观切换即时
				// 重解析），仅在令牌缺失时回退到浅色常量；无需监听主题变化。
				style.textContent = `
	.wsm-drop-hint{outline:2px dashed var(--dsw-alias-state-business-primary,#4176e6)!important;outline-offset:-2px;border-radius:8px}
	.wsm-picked{outline:2px solid var(--dsw-alias-state-business-primary,#4176e6)!important;outline-offset:-2px;border-radius:8px;background:var(--dsw-alias-interactive-bg-selected,rgba(65,118,230,.12))!important}
	.wsm-pick-badge{flex:none;font-size:10px;line-height:1;padding:2px 6px;border-radius:99px;background:var(--dsw-alias-state-business-primary,#4176e6);color:var(--dsw-alias-label-primary-foreground,#fff);pointer-events:none}
	.wsm-batch-count{position:fixed;left:12px;bottom:12px;z-index:2147483500;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#111);border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));border-radius:10px;padding:8px 14px;font-size:12.5px;box-shadow:0 8px 24px rgba(0,0,0,.15)}
	.wsm-overlay{position:fixed;inset:0;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.35));z-index:2147483000;display:flex;align-items:center;justify-content:center;font-family:inherit}
				.wsm-card{background:var(--dsw-specific-menu,#fff);color:var(--dsw-alias-label-primary,#111);
	 /* 桌面版主题的 --dsw-specific-menu 是半透明玻璃色，浮层会和底层文字重叠——
	    支持相对颜色语法的浏览器强制 alpha=1（不透明），旧内核保留上一行原样 */
	 background:rgb(from var(--dsw-specific-menu,#fff) r g b / 1);
	 border:1px solid var(--dsw-alias-border-l3,rgba(0,0,0,.12));border-radius:14px;min-width:340px;max-width:440px;
	 padding:18px 20px;box-shadow:0 12px 40px rgba(0,0,0,.25)}
	.wsm-title{font-size:15px;font-weight:600;margin-bottom:12px}
	.wsm-row{font-size:13px;line-height:20px;margin:6px 0;word-break:break-all}
	.wsm-label{color:var(--dsw-alias-label-secondary,#777)}
	.wsm-hint{font-size:12px;color:var(--dsw-alias-label-tertiary,#999);margin-top:10px;line-height:17px}
	.wsm-preview{font-size:12px;line-height:18px;white-space:pre-wrap;word-break:break-word;margin-top:10px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));border-radius:8px;background:var(--dsw-alias-bg-layer-1,#fafafa);color:var(--dsw-alias-label-secondary,#666)}
	.wsm-actions{display:flex;gap:8px;justify-content:flex-end;margin-top:16px}
	.wsm-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.15));background:transparent;color:var(--dsw-alias-label-primary,#111);
	 border-radius:8px;padding:6px 14px;font-size:13px;cursor:pointer}
	.wsm-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05))}
	.wsm-btn.primary{background:var(--dsw-alias-button-primary-fill,#111);color:var(--dsw-alias-label-primary-foreground,#fff);border-color:transparent}
	.wsm-btn.primary:hover{background:var(--dsw-alias-button-primary-hover,#333)}
	.wsm-btn:disabled{opacity:.5;cursor:default}
	.wsm-toast{position:fixed;left:50%;transform:translateX(-50%);bottom:28px;z-index:2147483600;
	 background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#111);
	 border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));border-radius:10px;padding:9px 16px;font-size:13px;
	 box-shadow:0 8px 24px rgba(0,0,0,.2);max-width:70vw}
	.wsm-toast.err{border-color:var(--dsw-alias-state-error-primary,#dc2626)}
	.wsm-panel{color:var(--dsw-alias-label-primary,#111)}
	.wsm-panel h3{font-size:14px;font-weight:600;margin:0 0 8px}
	.wsm-scanrow{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:10px 0 12px}
	.wsm-btn.small{padding:4px 10px;font-size:12px}
	.wsm-list{display:flex;flex-direction:column;gap:6px;margin-bottom:14px}
	.wsm-item{display:flex;gap:8px;align-items:center;font-size:12.5px;padding:6px 9px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:8px;background:var(--dsw-alias-bg-layer-1,#fafafa)}
	.wsm-mono{font-family:ui-monospace,Consolas,Menlo,monospace}
	.wsm-badge{flex:none;font-size:11px;padding:1px 7px;border-radius:99px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.15));color:var(--dsw-alias-label-secondary,#666)}
	.wsm-badge.err{color:var(--dsw-alias-state-error-primary,#dc2626);border-color:currentColor}
	.wsm-badge.warn{color:var(--dsw-alias-state-warning-primary,#d97706);border-color:currentColor}
	.wsm-cwd{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary,#999)}
	.wsm-select{font:inherit;font-size:12px;background:var(--dsw-specific-input-major,#fff);color:var(--dsw-alias-label-primary,#111);border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.15));border-radius:6px;padding:3px 6px;max-width:220px}
	.wsm-input{flex:1.4;min-width:170px;font:inherit;font-size:12px;background:var(--dsw-specific-input-major,#fff);color:var(--dsw-alias-label-primary,#111);border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.15));border-radius:6px;padding:3px 7px}
	.wsm-input::placeholder{color:var(--dsw-alias-label-tertiary,#999)}
	.wsm-note{margin-top:8px;font-size:12.5px;color:var(--dsw-alias-label-secondary,#666);white-space:pre-wrap;word-break:break-all}
	.wsm-caption{display:flex;align-items:center;gap:5px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#666);margin-bottom:6px}
	.wsm-help{flex:none;display:inline-flex;width:15px;height:15px;border-radius:50%;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.2));align-items:center;justify-content:center;font-size:10px;font-weight:400;color:var(--dsw-alias-label-tertiary,#999);cursor:help;user-select:none}
	.wsm-history{margin-top:16px;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1))}
	`;
				document.head.appendChild(style);
			}

			function toast(text, isError) {
				const el = document.createElement("div");
				el.className = "wsm-toast" + (isError ? " err" : "");
				el.textContent = text;
				document.body.appendChild(el);
				setTimeout(() => el.remove(), isError ? 7000 : 4200);
			}

			/** 行元素判定：会话行 vs 工作区标题行（基于 ARIA 语义，非哈希类名）。 */
			const sessionRow = (el) => el?.closest?.('div[role="treeitem"][aria-selected]');
			const headerRow = (el) => el?.closest?.('div[role="treeitem"][aria-expanded]');

			/**
			 * 解析官方侧边栏的视图 store 实例（含 actions.syncSessionOrderAccount 与 getSnapshot）。
			 * 正式通道：sidebar.workspaces 槽位注册项自带 store 句柄，经 ctx.slots.resolveStore 取实例；
			 * 槽位通道不可用时兜底走 React fiber 爬升找官方组件 props。全部 fail-soft。
			 * DSH 0.4 起官方移除了 syncSessionOrderAccount 与 updatedAt 排序账本，
			 * 改由 orderByRecency 动态计算；这里会返回 null，调用方静默跳过（无需再修排序）。
			 */
			function resolveViewStore(ctx) {
				try {
					const entry = ctx.slots?.entries?.("sidebar.workspaces")?.find?.((e) => e?.store);
					if (entry) return ctx.slots.resolveStore(entry.store);
				} catch { /* ignore */ }
				try {
					const anchor = document.querySelector('div[role="treeitem"][aria-expanded]');
					const fiberKey = anchor && Object.keys(anchor).find((k) => k.startsWith("__reactFiber$"));
					if (!fiberKey) return null;
					for (let fiber = anchor[fiberKey]; fiber; fiber = fiber.return) {
						const p = fiber.memoizedProps;
						if (p && typeof p.syncSessionOrderAccount === "function") {
							return {
								actions: { syncSessionOrderAccount: p.syncSessionOrderAccount },
								getSnapshot: () => ({
									orderBy: p.orderBy,
									groupBy: undefined,
									sessionOrderByAccount: p.sessionOrderByAccount,
									sessionUpdatedAtByAccount: p.sessionUpdatedAtByAccount
								})
							};
						}
					}
				} catch { /* ignore */ }
				return null;
			}

			/** 复刻官方 compareSessionRecency：updatedAt 降序，id 升序平局裁决。 */
			function recencyCompare(stamps) {
				return (a, b) => {
					const av = stamps?.[a] ?? Number.NEGATIVE_INFINITY;
					const bv = stamps?.[b] ?? Number.NEGATIVE_INFINITY;
					if (av !== bv) return bv - av;
					return a < b ? -1 : 1;
				};
			}

			/**
			 * DSH <= 0.3：官方侧边栏为每个工作区维护「最近更新」排序账本
			 * （sessionOrderByAccount / sessionUpdatedAtByAccount）；新移入的会话必然不在账本里，
			 * 会被官方"活跃提升"策略错误置顶，且账本记住该顺序。经官方 store action 修正该工作区的账本：
			 * 成员时间戳齐全时直接写入正确的最近更新顺序（成员 = 账本现有顺序 ∪ 本次移入的会话），
			 * 否则清空账本让官方 reconcile 全量重排。
			 * DSH 0.4+：官方改为 orderByRecency 动态计算且无该 action，resolveViewStore 返回 null，此处直接跳过。
			 */
			function scheduleRecencyFix(ctx, workspaceId, movedIds = []) {
				if (!workspaceId) return;
				const attempt = () => {
					try {
						const view = resolveViewStore(ctx);
						// DSH 0.4+ 没有旧排序账本（排序由官方动态计算），静默跳过
						if (!view || typeof view.actions?.syncSessionOrderAccount !== "function") return;
						const snap = view.getSnapshot();
						// flat 模式没有跨组"提升"行为；手动排序绝不能动用户自定义顺序
						if (!snap || snap.orderBy !== "updated" || snap.groupBy === "flat") return;
						const stamps = snap.sessionUpdatedAtByAccount?.[workspaceId];
						const members = [...new Set([...(snap.sessionOrderByAccount?.[workspaceId] ?? []), ...movedIds])];
						if (members.length > 0 && stamps && members.every((id) => Object.hasOwn(stamps, id))) {
							// 时间戳齐全：直接写入正确的「最近更新」顺序
							const order = [...members].sort(recencyCompare(stamps));
							const updatedAt = {};
							for (const id of members) updatedAt[id] = stamps[id];
							view.actions.syncSessionOrderAccount(workspaceId, order, updatedAt);
							console.debug("[workspace-mover] recency fix: rewrote order for", workspaceId);
						} else {
							// 变更帧尚未处理完（账本缺新会话的时间戳）：清空账本，官方 reconcile 全量重排
							view.actions.syncSessionOrderAccount(workspaceId, [], {});
							console.debug("[workspace-mover] recency fix: wiped account for", workspaceId);
						}
					} catch (err) {
						console.debug("[workspace-mover] recency fix failed:", err?.message ?? err);
					}
				};
				// 工作区变更帧可能晚于 RPC 返回；多试几次覆盖竞态，最后一试必然在帧落地后
				attempt();
				setTimeout(attempt, 400);
				setTimeout(attempt, 1200);
			}

				/**
				 * DSH 0.1.5 的工作区 feed 是最终来源，但批量迁移会先收到源组移除帧，
				 * 目标组 upsert 可能在下一个微任务才到达。用公开的 no-op reorder API
				 * 取回宿主确认的完整目标投影，避免界面短暂把会话放进“未分组”。
				 */
				async function reconcileWorkspaceProjection(ctx, workspaceId, sessionIds = []) {
					const ids = [...new Set((Array.isArray(sessionIds) ? sessionIds : [])
						.map((id) => String(id ?? "")).filter(Boolean))];
					if (!workspaceId || ids.length === 0) return false;
					const workspaces = ctx?.get?.("workspaces");
					const list = workspaces?.list;
					const ready = () => {
						try {
							const snapshot = list?.getSnapshot?.();
							const item = snapshot?.items?.find?.((candidate) => String(candidate.workspaceId) === String(workspaceId));
							const members = new Set((item?.sessionIds ?? []).map((id) => String(id)));
							return Boolean(item) && ids.every((id) => members.has(id));
						} catch {
							return false;
						}
					};
					if (ready()) return true;
					if (typeof workspaces?.insertSessionBefore !== "function") return false;
					try {
						// beforeSessionId === sessionId 是官方定义的幂等 no-op，仍返回完整 WorkspaceView。
						await workspaces.insertSessionBefore(workspaceId, ids[0], ids[0]);
						return ready();
					} catch (err) {
						console.debug("[workspace-mover] projection reconcile skipped:", err?.message ?? err);
						return false;
					}
				}

				/** 弹窗实例计数：为 aria-labelledby 生成稳定且唯一的关联 id。 */
				let overlaySeq = 0;

				function injectOverlay() {
					const uid = `wsm-title-${++overlaySeq}`;
					const overlay = document.createElement("div");
					overlay.className = "wsm-overlay";
					overlay.innerHTML = `
	<div class="wsm-card" role="dialog" aria-modal="true" aria-labelledby="${uid}">
	  <div class="wsm-title" id="${uid}"></div>
	  <div class="wsm-row"><span class="wsm-label"></span> <b class="wsm-session"></b></div>
	  <div class="wsm-row"><span class="wsm-label"></span> <b class="wsm-target"></b></div>
	  <div class="wsm-row wsm-fork-row" hidden><span class="wsm-label"></span> <select class="wsm-select wsm-fork-mode"></select></div>
	  <div class="wsm-hint"></div>
	  <div class="wsm-preview" hidden></div>
	  <div class="wsm-actions">
	    <button class="wsm-btn wsm-cancel"></button>
	    <button class="wsm-btn primary wsm-ok"></button>
	  </div>
	</div>`;
					const [rowS, rowT] = overlay.querySelectorAll(".wsm-row > .wsm-label");
					rowS.textContent = t("session") + "：";
					rowT.textContent = t("target") + "：";
					overlay.querySelector(".wsm-cancel").textContent = t("cancel");
					// 标题/正文/确认按钮文案由 confirmMove 按单条或批量场景写入
					return overlay;
				}

				/**
				 * 挂载弹窗并补齐可达性：焦点进入弹窗、Tab 在弹窗内循环、
				 * 背景点击关闭。`onKey` 是各调用方自己的 Escape 处理（用于释放监听器）。
				 * 必须**先 append 再 focus**——未挂到文档上的元素在浏览器里无法聚焦。
				 */
				function openDialog(overlay, close) {
					overlay.addEventListener("click", (e) => { if (e.target === overlay) close(null); });
					document.body.appendChild(overlay);
					const card = overlay.querySelector(".wsm-card");
					const focusables = [...card.querySelectorAll("button:not(:disabled)")];
					(focusables.find((b) => b.classList.contains("primary")) ?? focusables[0] ?? card)?.focus?.();
					overlay.addEventListener("keydown", (e) => {
						if (e.key !== "Tab" || focusables.length === 0) return;
						const at = focusables.indexOf(document.activeElement);
						const next = e.shiftKey
							? (at <= 0 ? focusables.length - 1 : at - 1)
							: (at === -1 || at === focusables.length - 1 ? 0 : at + 1);
						// 自管焦点：避免 Tab 跑到弹窗背后的侧边栏/输入框
						focusables[next]?.focus?.();
					});
				}

				function formatPreviewBytes(value) {
					const n = Number(value);
					if (!Number.isFinite(n) || n <= 0) return "0 B";
					const units = ["B", "KB", "MB", "GB"];
					const at = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
					return `${(n / (1024 ** at)).toFixed(at === 0 ? 0 : 1)} ${units[at]}`;
				}

				function confirmMove({ sessionId, sessionTitle, workspace, workspaces, loadPreview, batchCount, unresolvedCount, preview }) {
					return new Promise((resolve) => {
						const overlay = injectOverlay();
						const okBtn = overlay.querySelector(".wsm-ok");
						let selectedWorkspace = workspace;
						let previewRequest = 0;
						let closed = false;
						overlay.querySelector(".wsm-title").textContent = batchCount ? t("batchConfirmTitle") : t("confirmTitle");
						overlay.querySelector(".wsm-session").textContent = batchCount
							? t("scannedN", { n: batchCount })
							: (sessionTitle || t("unnamedSession"));
						overlay.querySelector(".wsm-target").textContent = `${workspace.title}（${workspace.path}）`;
						let targetSelect = null;
						if (Array.isArray(workspaces) && typeof loadPreview === 'function') {
							targetSelect = document.createElement('select');
							targetSelect.className = 'wsm-select wsm-target-select';
							targetSelect.setAttribute('aria-label', t('target'));
							for (const item of workspaces) {
								const option = document.createElement('option');
								option.value = item.workspaceId;
								option.textContent = `${item.title} (${item.path})`;
								targetSelect.append(option);
							}
							targetSelect.value = workspace.workspaceId;
							overlay.querySelector('.wsm-target').textContent = '';
							overlay.querySelector('.wsm-target').append(targetSelect);
						}
						const forkRow = overlay.querySelector(".wsm-fork-row");
						const forkMode = overlay.querySelector(".wsm-fork-mode");
						forkRow.hidden = false;
						forkRow.querySelector(".wsm-label").textContent = t("forkMode") + "：";
						for (const [label, value] of [[t("forkCurrentOnly"), "current-only"], [t("forkIncludeDescendants"), "include-descendants"]]) {
							const option = document.createElement("option");
							option.value = value;
							option.textContent = label;
							forkMode.append(option);
						}
						forkMode.value = "current-only";
						const hint = overlay.querySelector(".wsm-hint");
						hint.textContent = `${batchCount ? t("batchHint", { count: batchCount }) : t("hint")} ${t("previewBackupHelp")} ${t("forkHint")}`;
						function renderPreview(plan) {
							preview = plan;
							if (!preview) return;
							if (!batchCount && typeof preview.title === 'string' && preview.title.trim()) {
								overlay.querySelector('.wsm-session').textContent = preview.title;
							}
							const statusLabels = {
								safe: t("previewSafe"),
								queued: t("previewQueued"),
								blocked: t("previewBlocked"),
								warning: t("previewWarningState")
							};
							const source = preview.source?.title || preview.source?.cwd || "—";
							const target = preview.target?.path || selectedWorkspace.path || "—";
							const warnings = Array.isArray(preview.warnings) ? preview.warnings.filter(Boolean).map(diagnosticText) : [];
							const previewBox = overlay.querySelector(".wsm-preview");
							previewBox.hidden = false;
							previewBox.textContent = [
								`${t("previewStatus")}: ${statusLabels[preview.status] || preview.status || "—"}`,
								`${t("previewSource")}: ${source}`,
								`${t("previewTarget")}: ${target}`,
								`${t("previewBackup")}: ${formatPreviewBytes(preview.estimatedBackupBytes)}${preview.backup?.reused ? ` (${t("previewBackupReused")})` : ""}`,
								warnings.length ? `${t("previewWarning")}: ${warnings.join("; ")}` : ""
							].filter(Boolean).join("\n");
							okBtn.disabled = preview.status === "blocked";
							okBtn.textContent = preview.running ? t('stopAndMove') : (batchCount ? t('batchMove') : t('move'));
							if (preview.status === 'queued' && !preview.liveMigration) {
								okBtn.disabled = true;
								previewBox.textContent += `\n${t('lifecycleUnavailable')}`;
							}
						}
						renderPreview(preview);
						async function refreshPreview() {
							const request = ++previewRequest;
							selectedWorkspace = workspaces.find((item) => item.workspaceId === targetSelect.value);
							okBtn.disabled = true;
							const box = overlay.querySelector('.wsm-preview');
							box.hidden = false;
							box.textContent = t('doctorChecking');
							try {
								const plan = await loadPreview(selectedWorkspace.workspaceId, forkMode.value || 'current-only');
								if (!closed && request === previewRequest) renderPreview(plan);
							} catch (err) {
								if (!closed && request === previewRequest) box.textContent = t('failed', { msg: errMsg(err) });
							}
						}
						if (targetSelect) {
							targetSelect.addEventListener('change', () => void refreshPreview());
							forkMode.addEventListener('change', () => void refreshPreview());
						}
						// 有行无法识别时必须如实说明——用户点"确认"之前要知道这次只搬走了一部分。
						if (unresolvedCount > 0) {
							const warn = document.createElement("div");
							warn.className = "wsm-hint";
							warn.textContent = t("idUnresolvedPartial", { n: unresolvedCount });
							hint.after(warn);
						}
						okBtn.textContent = preview?.running ? t('stopAndMove') : (batchCount ? t("batchMove") : t("move"));
						document.addEventListener("keydown", onKey);
						function onKey(e) { if (e.key === "Escape") close(null); }
						function close(value) {
							closed = true;
							overlay.remove();
							document.removeEventListener("keydown", onKey);
							resolve(value);
						}
						overlay.querySelector(".wsm-cancel").addEventListener("click", () => close(null));
						okBtn.addEventListener("click", () => {
							if (!okBtn.disabled) close({ mode: forkMode.value || "current-only", targetWorkspaceId: selectedWorkspace.workspaceId, stopRunning: preview?.running === true });
						});
						openDialog(overlay, close);
					});
				}

				/** 整组搬移对话框：选目标分组 → 确认。resolve(workspaceId) 或 resolve(null)。 */
				function confirmGroupMove({ workspace, workspaces, count }) {
					return new Promise((resolve) => {
						const overlay = injectOverlay();
						overlay.querySelector(".wsm-title").textContent = t("groupMoveTitle", { title: workspace.title });
						overlay.querySelector(".wsm-session").textContent = t("scannedN", { n: count });
						overlay.querySelector(".wsm-hint").textContent = t("groupMoveHint");
						const targetRow = overlay.querySelectorAll(".wsm-row")[1];
						targetRow.querySelector(".wsm-target").replaceWith((() => {
							const select = document.createElement("select");
							select.className = "wsm-select";
							select.style.maxWidth = "260px";
							select.append(new Option(t("allWorkspaces"), ""));
							for (const w of workspaces) {
								if (w.workspaceId === workspace.workspaceId) continue;
								select.append(new Option(`${w.title}（${w.path}）`, w.workspaceId));
							}
							return select;
						})());
						const okBtn = overlay.querySelector(".wsm-ok");
						okBtn.textContent = t("batchMove");
						okBtn.disabled = true;
						const select = overlay.querySelector("select.wsm-select");
						select.addEventListener("change", () => { okBtn.disabled = !select.value; });
						document.addEventListener("keydown", onKey);
						function onKey(e) { if (e.key === "Escape") close(null); }
						function close(value) {
							overlay.remove();
							document.removeEventListener("keydown", onKey);
							resolve(value);
						}
						overlay.querySelector(".wsm-cancel").addEventListener("click", () => close(null));
						okBtn.addEventListener("click", () => close(select.value || null));
						openDialog(overlay, close);
						okBtn.focus();
					});
				}

				/** 归档恢复目标选择对话框：列出全部分组（默认选中归位建议）。resolve(workspaceId) 或 resolve(null)。 */
				function pickRestoreTarget({ item, workspaces, suggestId }) {
					return new Promise((resolve) => {
						const overlay = injectOverlay();
						overlay.querySelector(".wsm-title").textContent = t("restorePickTitle", { title: item.title || t("unnamedSession") });
						overlay.querySelector(".wsm-session").textContent = item.ownerTitle ?? t("ownerGoneBadge");
						overlay.querySelector(".wsm-hint").textContent = item.cwd ?? "";
						const targetRow = overlay.querySelectorAll(".wsm-row")[1];
						targetRow.querySelector(".wsm-target").replaceWith((() => {
							const select = document.createElement("select");
							select.className = "wsm-select";
							select.style.maxWidth = "260px";
							select.append(new Option(t("allWorkspaces"), ""));
							for (const w of workspaces) {
								select.append(new Option(`${w.title}（${w.path}）`, w.workspaceId));
							}
							if (suggestId) select.value = suggestId;
							return select;
						})());
						const okBtn = overlay.querySelector(".wsm-ok");
						okBtn.textContent = t("restoreBtn");
						okBtn.disabled = true;
						const select = overlay.querySelector("select.wsm-select");
						select.addEventListener("change", () => { okBtn.disabled = !select.value; });
						document.addEventListener("keydown", onKey);
						function onKey(e) { if (e.key === "Escape") close(null); }
						function close(value) {
							overlay.remove();
							document.removeEventListener("keydown", onKey);
							resolve(value);
						}
						overlay.querySelector(".wsm-cancel").addEventListener("click", () => close(null));
						okBtn.addEventListener("click", () => close(select.value || null));
						if (select.value) okBtn.disabled = false;
						openDialog(overlay, close);
						select.focus();
					});
				}

			//#region v0.3 设置页「会话修复」面板
			const { useState, useEffect } = React;
			const h = (tag, props, ...children) => React.createElement(tag, props ?? null, ...children);

			function shortId(id) {
				return String(id ?? "?").slice(0, 13) + "…";
			}

			function rowTitle(row, sessionId) {
				// Whole-row text also contains relative timestamps and status labels.
				try {
					const key = Object.getOwnPropertyNames(row ?? {}).find((name) => name.startsWith('__reactFiber$'));
					for (let fiber = key ? row[key] : null; fiber; fiber = fiber.return) {
						const node = fiber.memoizedProps?.node;
						if (node && String(node.id) === String(sessionId) && typeof node.title === 'string' && node.title.trim()) return node.title.trim();
					}
				} catch { /* authoritative preview can supply the title */ }
				return '';
			}

			function fmtBytes(n) {
				if (!Number.isFinite(n) || n <= 0) return "0 B";
				if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
				if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
				return `${n} B`;
			}

			function fmtRange(item) {
				const from = item.oldest ? new Date(item.oldest).toLocaleDateString() : "";
				const to = item.newest ? new Date(item.newest).toLocaleDateString() : "";
				return from === to ? from : `${from} ~ ${to}`;
			}

			/** 「?」悬浮说明按钮：hover/长按显示白话解释，不占版面。 */
			const HelpDot = ({ text }) => h("span", { className: "wsm-help", title: text }, "?");

			function Caption({ text, help }) {
				return h("div", { className: "wsm-caption" }, text, help ? h(HelpDot, { text: help }) : null);
			}

			function RescuePanel({ rpcCall, ctx, hideTitle }) {
				const [scan, setScan] = useState(null);
				const [workspaces, setWorkspaces] = useState([]);
				const [audit, setAudit] = useState(null);
				const [wsInputs, setWsInputs] = useState({});
				const [busy, setBusy] = useState(false);
				const [picked, setPicked] = useState({});
				const [note, setNote] = useState("");
				const [history, setHistory] = useState([]);
				const [archived, setArchived] = useState(null);
				const [trash, setTrash] = useState(null);
				const [backups, setBackups] = useState(null);
				const [tasks, setTasks] = useState(null);
				const [migrations, setMigrations] = useState(null);
				const [doctor, setDoctor] = useState(null);
				const [query, setQuery] = useState("");

				const call = async (endpoint, payload) => {
					const res = await rpcCall(endpoint, payload ?? {});
					if (!res?.ok) {
						// v1.4 错误码协议：code 随异常一起抛出，客户端按 code 决定交互（文案仅兜底）
						const err = new Error(res?.error?.message ?? endpoint);
						err.code = res?.error?.code;
						throw err;
					}
					return res.value;
				};

				// 面板改动落账后主动重拉工作区基线（公开 API）：实时变更帧链路偶发不落地，
				// 不重拉的话侧边栏可能把会话先归到「未分组」，要刷新网页才归位。
				const refreshWorkspaces = () => { try { ctx?.get?.("workspaces")?.refresh?.(); } catch { /* ignore */ } };

				const runScan = async () => {
					setBusy(true);
					try {
						const [s, w, h, a, ar, tr, bp, tk, mq] = await Promise.all([call("mover.scan"), call("mover.workspaces"), call("mover.history"), call("mover.ws.audit"), call("mover.archived"), call("mover.trash.list"), call("mover.backups.list"), call("mover.tasks.list"), call("mover.migrations.list")]);
						setScan(s);
						setWorkspaces(w.items ?? []);
						setHistory(h.items ?? []);
						setAudit(a);
						setArchived(ar);
						setTrash(tr);
						setBackups(bp);
						setTasks(tk);
						setMigrations(mq);
					} catch (err) {
						setNote(t("failed", { msg: errMsg(err) }));
					} finally {
						setBusy(false);
					}
				};

				useEffect(() => { void runScan(); }, []);

				// 自检（v2.2）：只读诊断，结果常驻面板直到下次运行或重新扫描
				const runDoctorNow = async () => {
					setBusy(true);
					setNote(t("doctorChecking"));
					try {
						const value = await call("mover.doctor");
						setDoctor(value);
						setNote(`${t("doctorSummary", value.summary)}${value.pluginVersion ? ` · v${value.pluginVersion}` : ""}`);
					} catch (err) {
						setNote(t("failed", { msg: errMsg(err) }));
					} finally {
						setBusy(false);
					}
				};

				const relink = async (item) => {
					const target = picked[item.sessionId];
					if (!target) return void setNote(t("pickTarget"));
					setBusy(true);
					setNote("");
					try {
						const res = await rpcCall("mover.move", { sessionId: item.sessionId, sessionTitle: item.title, targetWorkspaceId: target });
						if (!res?.ok) {
							const err = new Error(res?.error?.message ?? "move failed");
							err.code = res?.error?.code;
							throw err;
						}
						const wsTitle = workspaces.find((w) => w.workspaceId === target)?.title ?? "";
						setNote(res.value?.attached ? t("selfHealed") : t("relinked", { title: wsTitle }));
						refreshWorkspaces();
						scheduleRecencyFix(ctx, target, [item.sessionId]);
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				const attach = async (item) => {
					setBusy(true);
					setNote("");
					try {
						const res = await call("mover.repair", { actions: [{ sessionId: item.sessionId, kind: "attach" }] });
						const r = res.results?.[0];
						if (!r?.ok) throw new Error(r?.error ?? "attach failed");
						const wsTitle = workspaces.find((w) => w.workspaceId === r.attachedTo)?.title ?? r.attachedTo ?? "";
						setNote(t("attachedMsg", { ws: wsTitle }));
						refreshWorkspaces();
						scheduleRecencyFix(ctx, r.attachedTo, [item.sessionId]);
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				// 误放归位：只修正记账归属（磁盘文件本就在正确位置），不动文件
				const homeOne = async (it) => {
					setBusy(true);
					setNote("");
					try {
						const res = await call("mover.repair", { actions: [{ sessionId: it.sessionId, kind: "home" }] });
						const r = res.results?.[0];
						if (!r?.ok) throw new Error(r?.error ?? "home failed");
						const wsTitle = workspaces.find((w) => w.workspaceId === r.homedTo)?.title ?? r.homedTo ?? "";
						setNote(t("homedMsg", { ws: wsTitle }));
						refreshWorkspaces();
						scheduleRecencyFix(ctx, r.homedTo, [it.sessionId]);
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				const homeAll = async (list) => {
					setBusy(true);
					setNote("");
					try {
						const res = await call("mover.repair", { actions: list.map((it) => ({ sessionId: it.sessionId, kind: "home" })) });
						const okN = (res.results ?? []).filter((r) => r.ok).length;
						const failN = (res.results ?? []).length - okN;
						let msg = t("homeAllDone", { n: okN });
						if (failN > 0) msg += t("batchFailTail", { n: failN });
						setNote(msg);
						refreshWorkspaces();
						const homes = [...new Set((res.results ?? []).filter((r) => r.ok).map((r) => r.homedTo))];
						for (const wid of homes) scheduleRecencyFix(ctx, wid, list.map((it) => it.sessionId));
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				const undo = async (entry) => {
					if (!window.confirm(t("undoConfirm"))) return;
					setBusy(true);
					setNote("");
					try {
						const result = await call("mover.undo", { historyId: entry.id });
						let noteText = t("undone");
						if ((result?.failedCount ?? 0) > 0) noteText += t("batchUndoPartial", { n: result.failedCount });
						setNote(noteText);
						// 撤回同样会把会话变回原分组的"账本新面孔"，一并修正「最近更新」排序
						const movedBack = new Set((result?.results ?? []).filter((r) => r.ok).map((r) => String(r.sessionId)));
						const perWorkspace = new Map();
						const addBack = (wid, sids) => {
							if (!wid) return;
							const arr = perWorkspace.get(wid) ?? [];
							for (const sid of sids) arr.push(String(sid));
							perWorkspace.set(wid, arr);
						};
						if (entry.batch) {
							for (const s of entry.sessions ?? []) {
								if (movedBack.has(String(s.sessionId))) addBack(s.sourceWorkspaceId, [s.sessionId]);
							}
						} else {
							addBack(result?.to?.workspaceId ?? entry.sourceWorkspaceId, [result?.sessionId ?? entry.sessionId]);
						}
						for (const [wid, sids] of perWorkspace) scheduleRecencyFix(ctx, wid, sids);
						refreshWorkspaces();
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				// 工作区搬家向导：dryRun 盘点 → 原生确认框亮出起讫与数量 → 执行
				const repoint = async (row) => {
					const nextPath = String(wsInputs[row.workspaceId] ?? "").trim();
					if (!nextPath) return void setNote(t("wsNeedPath"));
					setBusy(true);
					setNote("");
					try {
						const dry = await call("mover.repoint", { workspaceId: row.workspaceId, fromPath: row.path, newPath: nextPath, dryRun: true });
						if (!window.confirm(t("wizardConfirm", { title: row.title, from: row.path, to: nextPath, count: dry.count }))) return;
						const res = await call("mover.repoint", { workspaceId: row.workspaceId, fromPath: row.path, newPath: nextPath });
						let message = t("wizardDone", { title: row.title, n: res.movedCount });
						if (res.skipped?.length > 0) message += t("wizardSkippedTail", { n: res.skipped.length });
						setNote(message);
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				// 归档恢复：从 registry 全局归档集移除（记账槽未动，自动回原分组原位置）；
				// 带 targetWorkspaceId 且 ≠ 归属时，宿主顺路走常规迁移（备份/撤销全套保护）。
				const restoreOne = async (item, targetWorkspaceId) => {
					setBusy(true);
					setNote("");
					try {
						await call("mover.unarchive", { sessionId: item.sessionId, targetWorkspaceId: targetWorkspaceId || undefined });
						const wid = targetWorkspaceId || item.ownerWorkspaceId;
						const wsTitle = workspaces.find((w) => w.workspaceId === wid)?.title ?? "";
						setNote(t("restoreDone", { ws: wsTitle || "?" }));
						if (wid) scheduleRecencyFix(ctx, wid, [item.sessionId]);
						refreshWorkspaces();
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				const restoreTo = async (item) => {
					const targetId = await pickRestoreTarget({ item, workspaces, suggestId: item.suggestedWorkspaceId });
					if (!targetId) return;
					await restoreOne(item, targetId);
				};

				// 空分组删除：动手前重拉一次原始记账，仍为空才删（防扫描与点击之间刚建了会话）。
				// 官方 workspaces.delete() 成功即 resolve（void）、失败 reject，没有 {ok} 信封。
				const deleteEmptyOne = async (ws) => {
					if (!window.confirm(t("emptyWsConfirmOne", { title: ws.title, path: ws.path }))) return;
					setBusy(true);
					setNote("");
					try {
						const fresh = await call("mover.workspaces");
						const current = (fresh.items ?? []).find((it) => it.workspaceId === ws.workspaceId);
						if (!current || (current.rawSessionCount ?? 0) !== 0) {
							setNote(t("emptyWsStale", { title: ws.title }));
							return;
						}
						await ctx?.get?.("workspaces")?.delete?.(ws.workspaceId);
						setNote(t("emptyWsDone", { n: 1 }));
						refreshWorkspaces();
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				const deleteEmptyAll = async (list) => {
					if (!window.confirm(t("emptyWsConfirmAll", { n: list.length }))) return;
					setBusy(true);
					setNote("");
					try {
						const fresh = await call("mover.workspaces");
						let n = 0;
						for (const ws of list) {
							const current = (fresh.items ?? []).find((it) => it.workspaceId === ws.workspaceId);
							if (!current || (current.rawSessionCount ?? 0) !== 0) continue;
							try {
								await ctx?.get?.("workspaces")?.delete?.(ws.workspaceId);
								n++;
							} catch { /* 单个失败不影响其余 */ }
						}
						setNote(n > 0 ? t("emptyWsDone", { n }) : t("emptyWsStale", { title: list[0]?.title ?? "?" }));
						refreshWorkspaces();
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				// 失败双通道：面板底部 note + toast 浮层（note 在长列表里容易被错过）
				const failNote = (err) => {
					const raw = String(err?.message ?? err);
					const stale = /inactive context/.test(raw);
					const resident = /resident in memory/.test(raw);
					const busy = (err?.code === "busy" || resident) && !stale;
					const msg = stale ? t("contextStale")
						: !busy ? t("failed", { msg: raw })
						: resident ? t("residentRefuse") : t("sessionBusy");
					setNote(msg);
					toast(msg, true);
				};

				// 删除会话 → 回收站（四件套清理，manifest 可还原）
				const deleteToTrash = async (item) => {
					if (!window.confirm(t("deleteConfirm", { title: item.title || t("unnamedSession") }))) return;
					setBusy(true);
					setNote("");
					try {
						await call("mover.session.delete", { sessionId: item.sessionId });
						setNote(t("deletedMsg"));
						refreshWorkspaces();
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				// 回收站还原：先试原位置（最忠实），原位置被占/无分组时打开选择器换目标
				const trashRestore = async (item) => {
					setBusy(true);
					setNote("");
					try {
						const res = await call("mover.trash.restore", { sessionId: item.sessionId });
						const wsTitle = workspaces.find((w) => w.workspaceId === res?.workspaceId)?.title ?? res?.workspaceId ?? "";
						setNote(t("restoreDone", { ws: wsTitle }));
						if (res?.workspaceId) scheduleRecencyFix(ctx, res.workspaceId, [item.sessionId]);
						refreshWorkspaces();
						await runScan();
					} catch (err) {
						const msg = String(err?.message ?? err);
						// code 优先（conflict/not-found），英文文案正则保留为旧宿主兜底
						const needsPicker = err?.code === "conflict" || /no registered workspace|already exists/.test(msg);
						if (!needsPicker) {
							setNote(t("failed", { msg }));
							return;
						}
						setBusy(false);
						const targetId = await pickRestoreTarget({ item, workspaces, suggestId: item.ownerWorkspaceId });
						if (!targetId) return;
						setBusy(true);
						try {
							const res2 = await call("mover.trash.restore", { sessionId: item.sessionId, targetWorkspaceId: targetId });
							const wsTitle = workspaces.find((w) => w.workspaceId === res2?.workspaceId)?.title ?? res2?.workspaceId ?? "";
							setNote(t("restoreDone", { ws: wsTitle }));
							if (res2?.workspaceId) scheduleRecencyFix(ctx, res2.workspaceId, [item.sessionId]);
							refreshWorkspaces();
							await runScan();
						} catch (err2) {
							failNote(err2);
						} finally {
							setBusy(false);
						}
					}
				};

				const trashRestoreTo = async (item) => {
					const targetId = await pickRestoreTarget({ item, workspaces, suggestId: item.ownerWorkspaceId });
					if (!targetId) return;
					setBusy(true);
					setNote("");
					try {
						const res = await call("mover.trash.restore", { sessionId: item.sessionId, targetWorkspaceId: targetId });
						const wsTitle = workspaces.find((w) => w.workspaceId === res?.workspaceId)?.title ?? res?.workspaceId ?? "";
						setNote(t("restoreDone", { ws: wsTitle }));
						if (res?.workspaceId) scheduleRecencyFix(ctx, res.workspaceId, [item.sessionId]);
						refreshWorkspaces();
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				const purgeOne = async (item) => {
					if (!window.confirm(t("purgeConfirm", { title: item.title || t("unnamedSession") }))) return;
					// 彻底删除不可撤销：顺便问一句要不要把该会话的迁移备份也清掉
					//（这些备份此刻已无还原对象，留着只会变成孤儿字节）。
					const purgeBackups = item.backupCount > 0
						? window.confirm(t("purgeBackupsToo", { n: item.backupCount }))
						: false;
					setBusy(true);
					setNote("");
					try {
						const res = await call("mover.trash.purge", { sessionId: item.sessionId, purgeBackups });
						let msg = t("purgedMsg", { n: res?.purged ?? 1 });
						if ((res?.backupsDeleted ?? 0) > 0) msg += t("purgeBackupsDone", { n: res.backupsDeleted });
						setNote(msg);
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				const purgeAll = async (list) => {
					if (!window.confirm(t("purgeAllConfirm", { n: list.length }))) return;
					setBusy(true);
					setNote("");
					try {
						const res = await call("mover.trash.purge", { all: true });
						setNote(t("purgedMsg", { n: res?.purged ?? list.length }));
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				// 备份恢复：默认回备份时的原位置；原位置缺分组/被占时打开选择器换目标
				const backupRestore = async (item) => {
					setBusy(true);
					setNote("");
					const finish = (res) => {
						const wsTitle = workspaces.find((w) => w.workspaceId === res?.workspaceId)?.title ?? res?.workspaceId ?? "";
						setNote(t("restoreDone", { ws: wsTitle }));
						if (res?.workspaceId) scheduleRecencyFix(ctx, res.workspaceId, [item.sessionId]);
						refreshWorkspaces();
						return runScan();
					};
					try {
						finish(await call("mover.backups.restore", { sessionId: item.sessionId }));
					} catch (err) {
						const msg = String(err?.message ?? err);
						// code 优先（conflict/not-found），英文文案正则保留为旧宿主兜底
						const needsPicker = err?.code === "conflict" || /no registered workspace|already exists/.test(msg);
						if (!needsPicker) {
							setNote(t("failed", { msg }));
							return;
						}
						setBusy(false);
						const normalized = (p) => String(p ?? "").replace(/[\\/]+$/, "").toLowerCase();
						const suggestId = workspaces.find((w) => normalized(w.path) === normalized(item.cwd))?.workspaceId ?? null;
						const targetId = await pickRestoreTarget({ item, workspaces, suggestId });
						if (!targetId) return;
						setBusy(true);
						try {
							finish(await call("mover.backups.restore", { sessionId: item.sessionId, targetWorkspaceId: targetId }));
						} catch (err2) {
							failNote(err2);
						} finally {
							setBusy(false);
						}
						return;
					}
					setBusy(false);
				};

				const backupDelete = async (item) => {
					if (!window.confirm(t("backupDeleteConfirm", { title: item.title || item.sessionId, n: item.count }))) return;
					setBusy(true);
					setNote("");
					try {
						const res = await call("mover.backups.deleteOne", { sessionId: item.sessionId });
						setNote(t("backupDeletedMsg", { n: res?.deleted ?? 0 }));
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				/**
				 * 清理全部孤儿备份组的字节。孤儿 = 会话档案已不存在，这些备份不会被
				 * 任何操作再引用；逐组调用既有端点，不新增 RPC 面。
				 */
				const backupDeleteOrphans = async () => {
					const orphans = (backupItems ?? []).filter((it) => it.orphan);
					if (orphans.length === 0) return;
					if (!window.confirm(t("backupOrphanConfirm", { n: orphans.length, size: fmtBytes(backups?.orphanBytes ?? 0) }))) return;
					setBusy(true);
					setNote("");
					let deleted = 0;
					let failed = 0;
					for (const item of orphans) {
						try {
							const res = await call("mover.backups.deleteOne", { sessionId: item.sessionId });
							deleted += res?.deleted ?? 0;
						} catch { failed++; }
					}
					setNote(failed > 0 ? t("backupOrphanPartial", { n: deleted, f: failed }) : t("backupDeletedMsg", { n: deleted }));
					setBusy(false);
					await runScan();
				};

				// 一键清除全部迁移备份：先 dryRun 取准确组数/份数/体积，再让用户确认；只删备份，不碰会话和其它文件。
				const backupClearAll = async () => {
					setBusy(true);
					setNote("");
					try {
						const preview = await call("mover.backups.clear", { dryRun: true });
						if (!(preview?.deleted > 0)) {
							setNote(t("backupClearedMsg", { n: 0, size: fmtBytes(0) }));
							return;
						}
						setBusy(false);
						if (!window.confirm(t("backupClearAllConfirm", { g: preview.groups ?? 0, n: preview.deleted, size: fmtBytes(preview.freedBytes ?? 0) }))) return;
						setBusy(true);
						const res = await call("mover.backups.clear", {});
						setNote((res?.failed ?? 0) > 0
							? t("backupClearPartial", { n: res?.deleted ?? 0, f: res.failed, size: fmtBytes(res?.freedBytes ?? 0) })
							: t("backupClearedMsg", { n: res?.deleted ?? 0, size: fmtBytes(res?.freedBytes ?? 0) }));
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				// 一键修复：可自动修复项（挂错归位 / 未记账补账）逐项处理，只动记账不搬文件
				const repairAll = async () => {
					setBusy(true);
					setNote("");
					try {
						const res = await call("mover.repairAll");
						setNote(t("repairAllDone", { n: res.fixedCount, s: res.skippedCount, f: res.failedCount }));
						const perWs = new Map();
						for (const r of res.fixed ?? []) {
							const wid = r.homedTo ?? r.attachedTo;
							if (wid) perWs.set(wid, [...(perWs.get(wid) ?? []), r.sessionId]);
						}
						for (const [wid, ids] of perWs) scheduleRecencyFix(ctx, wid, ids);
						refreshWorkspaces();
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				// 任务重试：只处理记录里未成功的项（当前位置实时解析，逐项隔离失败）
				const taskRetry = async (task) => {
					setBusy(true);
					setNote("");
					try {
						const res = await call("mover.tasks.retry", { taskId: task.id });
						setNote(t("taskRetryDone", { n: res.fixedCount, f: res.failedCount }));
						const perWs = new Map();
						for (const r of res.results ?? []) {
							if (!r.ok) continue;
							const item = (task.items ?? []).find((i) => i.sessionId === r.sessionId);
							const wid = task.targetWorkspaceId;
							if (wid) perWs.set(wid, [...(perWs.get(wid) ?? []), r.sessionId]);
						}
						for (const [wid, ids] of perWs) scheduleRecencyFix(ctx, wid, ids);
						refreshWorkspaces();
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				const taskForget = async (task) => {
					if (!window.confirm(t("taskForgetConfirm"))) return;
					setBusy(true);
					setNote("");
					try {
						await call("mover.tasks.forget", { taskId: task.id });
						setNote(t("taskForgottenMsg"));
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				const migrationRetry = async (task) => {
					setBusy(true);
					setNote("");
					try {
						await call("mover.migrations.retry", { taskId: task.id });
						setNote(t("queueRetryDone"));
						refreshWorkspaces();
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				const migrationRetryAll = async (taskIds) => {
					setBusy(true);
					setNote("");
					try {
						const result = await call("mover.migrations.retry", { taskIds });
						setNote(t("queueRetryAllDone", { n: result.retried ?? 0 }));
						refreshWorkspaces();
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				const migrationCancel = async (task) => {
					setBusy(true);
					setNote("");
					try {
						await call("mover.migrations.cancel", { taskId: task.id });
						setNote(t("queueCancelled"));
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				// 数据保护：按时间清理回收站与备份（dryRun 先出数字，确认后才真删）
				const dataCleanup = async () => {
					setBusy(true);
					setNote("");
					try {
						const preview = await call("mover.data.cleanup", { days: 30, dryRun: true });
						if (!preview.recyclePurged && !preview.backupDeleted) {
							setNote(t("dataCleanedMsg", { r: 0, b: 0, size: fmtBytes(0) }));
							return;
						}
						setBusy(false);
						const size = fmtBytes(preview.freedBytes);
						if (!window.confirm(t("dataCleanupConfirm", { r: preview.recyclePurged, b: preview.backupDeleted, size }))) return;
						setBusy(true);
						const res = await call("mover.data.cleanup", { days: 30 });
						setNote(t("dataCleanedMsg", { r: res.recyclePurged, b: res.backupDeleted, size: fmtBytes(res.freedBytes) }));
						await runScan();
					} catch (err) {
						failNote(err);
					} finally {
						setBusy(false);
					}
				};

				const items = scan?.items ?? [];
				const orphaned = items.filter((it) => it.status === "orphaned");
				const unregistered = items.filter((it) => it.status === "unregistered");
				const misfiled = items.filter((it) => it.status === "misfiled");
				const unreadable = items.filter((it) => it.status === "unreadable");
				const brokenWorkspaces = (audit?.items ?? []).filter((it) => it.status !== "ok");
				const emptyWorkspaces = workspaces.filter((w) => (w.rawSessionCount ?? 0) === 0);
				const archivedItems = archived?.items ?? [];
				const backupItems = backups?.items ?? [];
				// 回收站条目补上"该会话还有几份迁移备份"：彻底删除时顺带清理它们。
				const backupCountById = new Map(backupItems.map((it) => [String(it.sessionId), it.count]));
				const trashItems = (trash?.items ?? []).map((it) => ({
					...it,
					backupCount: backupCountById.get(String(it.sessionId)) ?? 0
				}));
				const taskItems = tasks?.items ?? [];
				// 面板筛选：标题 / 会话 ID / 路径 / 归属分组，命中任一即保留
				const q = query.trim().toLowerCase();
				const matchesQuery = (it) => {
					if (!q) return true;
					return [it.title, it.sessionId, it.cwd, it.homeTitle, it.ownerTitle].some((v) => String(v ?? "").toLowerCase().includes(q));
				};
				const orphanedV = orphaned.filter(matchesQuery);
				const unregisteredV = unregistered.filter(matchesQuery);
				const misfiledV = misfiled.filter(matchesQuery);
				const unreadableV = unreadable.filter(matchesQuery);
				const archivedV = archivedItems.filter(matchesQuery);
				const trashV = trashItems.filter(matchesQuery);
				const backupV = backupItems.filter(matchesQuery);
				const taskV = taskItems.filter((it) => matchesQuery({ ...it, title: null, cwd: it.targetPath }));
				const migrationItems = migrations?.items ?? [];
				const migrationV = migrationItems.filter((it) => !["done", "cancelled"].includes(it.state)).filter((it) => matchesQuery({ ...it, cwd: it.targetWorkspaceId }));
				const failedMigrationIds = migrationV.filter((it) => it.state === "failed").map((it) => it.id);
				const capCount = (shown, total) => (q ? `${shown}/${total}` : `${total}`);
				const counts = scan?.counts ?? {};
				const summaryParts = [
					["orphaned", t("stalePath")],
					["unregistered", t("ungroupedBadge")],
					["misfiled", t("misfiledLabel")],
					["unreadable", t("unreadable")]
				].filter(([k]) => (counts[k] ?? 0) > 0).map(([k, label]) => `${label} ${counts[k]}`);

				return h("div", { className: "wsm-panel" },
					hideTitle ? null : h("h3", null, t("rescueTitle"), " ", h(HelpDot, { text: t("rescueDetail") })),
					h("div", { style: { fontSize: "12.5px", lineHeight: "19px", color: "var(--dsw-alias-label-secondary,#666)" } },
						t("rescueShort"),
						hideTitle ? h(React.Fragment, null, " ", h(HelpDot, { text: t("rescueDetail") })) : null),
					h("div", { className: "wsm-scanrow" },
						h("button", { className: "wsm-btn small primary", disabled: busy, onClick: () => void runScan() }, busy ? t("scanning") : t("scan")),
						h("button", { className: "wsm-btn small", disabled: busy, onClick: () => void repairAll() }, t("repairAllBtn")),
						h("button", { className: "wsm-btn small", disabled: busy, onClick: () => { setDoctor(null); void runDoctorNow(); } }, busy ? t("doctorChecking") : t("doctorBtn")),
						h("input",
							{
								className: "wsm-input", placeholder: t("filterPh"), value: query, disabled: busy,
								onChange: (e) => setQuery(e.target.value), style: { maxWidth: "170px" }
							}
						),
						scan ? h("span", { style: { fontSize: "12.5px", color: "var(--dsw-alias-label-tertiary,#999)" } },
							t("scannedN", { n: scan.scanned }) + (summaryParts.length ? ` · ${summaryParts.join(" · ")}` : ""))
							: null
					),
					doctor ? h("div", { className: "wsm-list", style: { marginTop: "8px" } },
						doctor.checks.map((c) => h("div", { className: "wsm-item", key: c.id },
							h("span", { className: "wsm-badge" + (c.state === "fail" ? " err" : c.state === "warn" ? " warn" : "") },
								c.state === "pass" ? "✓" : c.state === "warn" ? "⚠" : "✗"),
							h("span", { className: "wsm-cwd", title: diagnosticText(c.detail), style: { whiteSpace: "normal", overflow: "visible", overflowWrap: "anywhere" } }, t(`doctor${c.id.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join("")}`) + (c.detail ? ` — ${diagnosticText(c.detail)}` : ""))
						))
					) : null,
					brokenWorkspaces.length > 0 ? h(Caption, { text: t("wsSection"), help: t("wsHelp") }) : null,
					brokenWorkspaces.length > 0 ? h("div", { className: "wsm-list" },
						brokenWorkspaces.map((row) => h("div", { className: "wsm-item", key: row.workspaceId },
							h("span", { className: "wsm-badge err" }, t("wsBadges")),
							h("b", { title: t("wsMemberLine", { n: row.memberCount }) }, row.title),
							h("span", { className: "wsm-cwd", title: row.path }, row.path),
							h("input",
								{
									className: "wsm-input", placeholder: t("wsNewPathPh"), disabled: busy,
									value: wsInputs[row.workspaceId] ?? "",
									onChange: (e) => setWsInputs((p) => ({ ...p, [row.workspaceId]: e.target.value }))
								}
							),
							h("button", { className: "wsm-btn small primary", disabled: busy, onClick: () => void repoint(row) }, t("wizardBtn"))
						))
					) : null,
					orphaned.length > 0 ? h(Caption, { text: `${t("orphanedCaption")} (${capCount(orphanedV.length, orphaned.length)})`, help: t("helpPath") }) : null,
					orphanedV.length > 0 ? h("div", { className: "wsm-list" },
						orphanedV.map((it) => h("div", { className: "wsm-item", key: it.sessionId },
								h("span", { className: "wsm-mono" }, it.title || t("unnamedSession")),
							it.archived ? h("span", { className: "wsm-badge" }, "archived") : null,
							h("span", { className: "wsm-cwd" }, it.cwd ?? "?"),
							h("select",
								{ className: "wsm-select", value: picked[it.sessionId] ?? "", onChange: (e) => setPicked((p) => ({ ...p, [it.sessionId]: e.target.value })) },
								h("option", { value: "" }, t("allWorkspaces")),
								workspaces.map((w) => h("option", { key: w.workspaceId, value: w.workspaceId }, `${w.title}（${w.path}）`))
							),
							h("button", { className: "wsm-btn small primary", disabled: busy || !picked[it.sessionId], onClick: () => void relink(it) }, t("relinkBtn")),
							h("button", { className: "wsm-btn small", disabled: busy, onClick: () => void deleteToTrash(it) }, t("deleteBtn"))
						))
					) : null,
					unregistered.length > 0 ? h(Caption, { text: `${t("unregCaption")} (${capCount(unregisteredV.length, unregistered.length)})`, help: t("helpUnreg") }) : null,
					unregisteredV.length > 0 ? h("div", { className: "wsm-list" },
						unregisteredV.map((it) => h("div", { className: "wsm-item", key: it.sessionId },
								h("span", { className: "wsm-mono" }, it.title || t("unnamedSession")),
							it.archived ? h("span", { className: "wsm-badge" }, "archived") : null,
							h("span", { className: "wsm-cwd" }, it.cwd ?? "?"),
							it.targetWorkspaceId
								// 有路径匹配的分组：一键原地补账
								? h("button", { className: "wsm-btn small", disabled: busy, onClick: () => void attach(it) }, t("attachBtn"))
								// 分组本身已被删除（或从未注册）：和失联会话一样真迁移到任意分组
								: h(React.Fragment, null,
									h("select",
										{ className: "wsm-select", value: picked[it.sessionId] ?? "", onChange: (e) => setPicked((p) => ({ ...p, [it.sessionId]: e.target.value })) },
										h("option", { value: "" }, t("allWorkspaces")),
										workspaces.map((w) => h("option", { key: w.workspaceId, value: w.workspaceId }, `${w.title}（${w.path}）`))
									),
									h("button", { className: "wsm-btn small primary", disabled: busy || !picked[it.sessionId], onClick: () => void relink(it) }, t("relinkBtn"))
								),
							h("button", { className: "wsm-btn small", disabled: busy, onClick: () => void deleteToTrash(it) }, t("deleteBtn"))
						))
					) : null,
					misfiled.length > 0 ? h(Caption, { text: `${t("misfiledCaption")} (${capCount(misfiledV.length, misfiled.length)})`, help: t("misfiledHelp") }) : null,
					misfiled.length > 1 ? h("div", { className: "wsm-scanrow" },
						h("button", { className: "wsm-btn small primary", disabled: busy, onClick: () => void homeAll(misfiledV.length > 0 ? misfiledV : misfiled) }, t("homeAllBtn"))
					) : null,
					misfiledV.length > 0 ? h("div", { className: "wsm-list" },
						misfiledV.map((it) => {
								const ownerNames = (it.ownerWorkspaceIds ?? [])
									.map((wid) => workspaces.find((w) => w.workspaceId === wid)?.title ?? wid.slice(0, 8))
									.join("/") || "?";
								return h("div", { className: "wsm-item", key: it.sessionId },
									h("span", { className: "wsm-mono" }, it.title || t("unnamedSession")),
									it.archived ? h("span", { className: "wsm-badge" }, "archived") : null,
									h("span", { className: "wsm-cwd", title: `${it.homePath ?? it.cwd ?? "?"}` }, `${ownerNames} → ${it.homeTitle ?? "?"}`),
									h("button", { className: "wsm-btn small primary", disabled: busy, onClick: () => void homeOne(it) }, t("homeBtn")),
									h("button", { className: "wsm-btn small", disabled: busy, onClick: () => void deleteToTrash(it) }, t("deleteBtn"))
								);
							})
						) : null,
					unreadable.length > 0 ? h(Caption, { text: `${t("unreadable")} (${capCount(unreadableV.length, unreadable.length)})` }) : null,
					unreadableV.length > 0 ? h("div", { className: "wsm-list" },
						unreadableV.map((it) => {
							const labels = {
								unsupported: t("unsupportedFormat"),
								"layout-unknown": t("layoutUnknown"),
								"corrupt-data": t("corruptData")
							};
							return h("div", { className: "wsm-item", key: it.sessionId },
								h("span", { className: "wsm-badge err" }, t("unreadable")),
								h("span", { className: "wsm-mono" }, it.sessionId),
								h("span", { className: "wsm-cwd", title: it.diagnosticDetail ?? "" },
									`${labels[it.diagnostic] ?? t("layoutUnknown")}${it.diagnosticDetail ? ` — ${it.diagnosticDetail}` : ""}`)
							);
						})
					) : null,
					archivedItems.length > 0 ? h(Caption, { text: `${t("archivedCaption")} (${capCount(archivedV.length, archivedItems.length)})`, help: t("archivedHelp") }) : null,
					// 扫描只解析最新 400 条档案，而归档会话通常很旧：大库上这里可能不是全部。
					archived?.truncated && archivedV.length > 0
						? h("div", { className: "wsm-note" }, t("archiveTruncated", { parsed: archived.scannedParsed ?? 0, total: archived.scannedTotal ?? 0 }))
						: null,
					archivedV.length > 0 ? h("div", { className: "wsm-list" },
						archivedV.map((it) => h("div", { className: "wsm-item", key: it.sessionId },
							h("span", { className: "wsm-mono" }, it.title || t("unnamedSession")),
							it.suggestedWorkspaceId ? h("span", { className: "wsm-badge" }, t("misfiledLabel")) : null,
							h("span", { className: "wsm-cwd", title: it.cwd ?? "" },
								it.ownerTitle ? it.ownerTitle : t("ownerGoneBadge")),
							h("button",
								{
									className: "wsm-btn small primary", disabled: busy || !it.ownerWorkspaceId,
									title: it.ownerWorkspaceId ? undefined : t("ownerGoneBadge"),
									onClick: () => void restoreOne(it)
								},
								t("restoreBtn")),
							h("button", { className: "wsm-btn small", disabled: busy, onClick: () => void restoreTo(it) }, t("restoreToBtn")),
							h("button", { className: "wsm-btn small", disabled: busy, onClick: () => void deleteToTrash(it) }, t("deleteBtn"))
						))
					) : null,
					trashItems.length + backupItems.length > 0 ? h("div", { className: "wsm-scanrow" },
						h("span", { style: { fontSize: "12.5px", color: "var(--dsw-alias-label-secondary,#666)" } },
							t("dataSummary", { r: trashItems.length, rSize: fmtBytes(trashItems.reduce((s, it) => s + (it.sizeBytes ?? 0), 0)), b: backupItems.length, bSize: fmtBytes(backupItems.reduce((s, it) => s + (it.totalBytes ?? 0), 0)) })),
						h("button", { className: "wsm-btn small", disabled: busy, onClick: () => void dataCleanup() }, t("dataCleanupBtn"))
					) : null,
					trashItems.length > 0 ? h(Caption, { text: `${t("trashCaption")} (${capCount(trashV.length, trashItems.length)})`, help: t("trashHelp") }) : null,
					trashItems.length > 1 ? h("div", { className: "wsm-scanrow" },
						h("button", { className: "wsm-btn small", disabled: busy, onClick: () => void purgeAll(trashItems) }, t("purgeAllBtn"))
					) : null,
					trashV.length > 0 ? h("div", { className: "wsm-list" },
						trashV.map((it) => h("div", { className: "wsm-item", key: it.entry },
							h("span", { className: "wsm-mono" }, it.title || t("unnamedSession")),
							h("span", { className: "wsm-cwd", title: it.cwd ?? "" }, it.ownerTitle || t("ownerGoneBadge")),
							h("span", { className: "wsm-cwd" }, it.deletedAt ? new Date(it.deletedAt).toLocaleDateString() : ""),
							h("button", { className: "wsm-btn small primary", disabled: busy, onClick: () => void trashRestore(it) }, t("restoreBtn")),
							h("button", { className: "wsm-btn small", disabled: busy, onClick: () => void trashRestoreTo(it) }, t("restoreToBtn")),
							h("button", { className: "wsm-btn small", disabled: busy, onClick: () => void purgeOne(it) }, t("purgeBtn"))
						))
					) : null,
					emptyWorkspaces.length > 0 ? h(Caption, { text: `${t("emptyWsCaption")} (${emptyWorkspaces.length})`, help: t("emptyWsHelp") }) : null,
					emptyWorkspaces.length > 1 ? h("div", { className: "wsm-scanrow" },
						h("button", { className: "wsm-btn small", disabled: busy, onClick: () => void deleteEmptyAll(emptyWorkspaces) }, t("emptyWsDeleteAll"))
					) : null,
					emptyWorkspaces.length > 0 ? h("div", { className: "wsm-list" },
						emptyWorkspaces.map((w) => h("div", { className: "wsm-item", key: w.workspaceId },
							h("b", null, w.title),
							h("span", { className: "wsm-cwd", title: w.path }, w.path),
							h("button", { className: "wsm-btn small", disabled: busy, onClick: () => void deleteEmptyOne(w) }, t("emptyWsDelete"))
						))
					) : null,
					h("div", { className: "wsm-history" },
						h(Caption, { text: t("historySection"), help: t("historyHelp") }),
						history.length > 0 ? h("div", { className: "wsm-list" }, history.slice(0, 20).map((entry) => {
							const isBatch = Boolean(entry.batch);
							const undoable = isBatch
								? (entry.sessions ?? []).some((s) => s.sourceWorkspaceId)
								: Boolean(entry.sourceWorkspaceId);
							return h("div", { className: "wsm-item", key: entry.id },
								h("span", { className: "wsm-mono" },
									isBatch ? t("batchEntryTitle", { n: entry.sessions?.length ?? 0 }) : (entry.title || t("unnamedSession"))),
								h("span", { className: "wsm-cwd", title: isBatch ? t("batchEntryTitle", { n: entry.sessions?.length ?? 0 }) : `${entry.sessionId}: ${entry.from} → ${entry.to}` },
									isBatch ? (entry.to ? `→ ${entry.to}` : "") : `${entry.from} → ${entry.to}`),
								h("button", { className: "wsm-btn small", disabled: busy || !undoable, title: undoable ? undefined : t("historyHelp"), onClick: () => void undo(entry) }, t("undoBtn"))
							);
						})) : h("div", { className: "wsm-note" }, t("historyEmpty"))
					),
					backupItems.length > 0 ? h(Caption, { text: `${t("backupsCaption")} (${capCount(backupV.length, backupItems.length)})`, help: t("backupsHelp") }) : null,
					backupItems.length > 0 ? h("div", { className: "wsm-scanrow" },
						h("button", { className: "wsm-btn small", disabled: busy, onClick: () => void backupClearAll() }, t("backupClearAllBtn"))
					) : null,
					// 孤儿备份：会话已不存在，这些字节不会被任何操作再引用，只能手动清。
					backups?.orphanGroups > 0
						? h("div", { className: "wsm-scanrow" },
							h("span", { style: { fontSize: "12.5px", color: "var(--dsw-alias-label-secondary,#666)" } },
								t("backupOrphanSummary", { n: backups.orphanGroups, size: fmtBytes(backups.orphanBytes ?? 0) })),
							h("button", { className: "wsm-btn small", disabled: busy, onClick: () => void backupDeleteOrphans() }, t("backupOrphanCleanup")))
						: null,
					backupV.length > 0 ? h("div", { className: "wsm-list" },
						backupV.map((it) => h("div", { className: "wsm-item", key: it.sessionId },
							h("span", { className: "wsm-mono" }, it.title || t("unnamedSession")),
							it.orphan ? h("span", { className: "wsm-badge warn", title: t("backupOrphanHelp") }, t("backupOrphanBadge")) : null,
							h("span", { className: "wsm-cwd", title: it.cwd ?? "" }, t("backupMeta", { n: it.count, size: fmtBytes(it.totalBytes), range: fmtRange(it) })),
							h("button", { className: "wsm-btn small primary", disabled: busy, onClick: () => void backupRestore(it) }, t("restoreBtn")),
							h("button", { className: "wsm-btn small", disabled: busy, onClick: () => void backupDelete(it) }, t("backupDeleteBtn"))
						))
					) : null,
					taskItems.length > 0 ? h(Caption, { text: `${t("tasksCaption")} (${capCount(taskV.length, taskItems.length)})`, help: t("tasksHelp") }) : null,
					taskV.length > 0 ? h("div", { className: "wsm-list" },
						taskV.map((it) => h("div", { className: "wsm-item", key: it.id },
							h("span", { className: "wsm-cwd" }, it.createdAt ? new Date(it.createdAt).toLocaleString() : ""),
							h("span", { className: "wsm-cwd", title: it.targetPath ?? "" }, `✓${it.done} ✗${it.failed} ⏸${it.skipped} / ${it.total}`),
							it.failed + it.skipped > 0
								? h("button", { className: "wsm-btn small primary", disabled: busy, onClick: () => void taskRetry(it) }, t("taskRetryBtn"))
								: null,
							h("button", { className: "wsm-btn small", disabled: busy, onClick: () => void taskForget(it) }, t("taskForgetBtn"))
						))
					) : null,
					migrationV.length > 0 ? h(Caption, { text: `${t("queueCaption")} (${capCount(migrationV.length, migrationItems.filter((it) => !["done", "cancelled"].includes(it.state)).length)})`, help: t("queueHelp") }) : null,
					failedMigrationIds.length > 1 ? h("div", { className: "wsm-scanrow" },
						h("button", { className: "wsm-btn small primary", disabled: busy, onClick: () => void migrationRetryAll(failedMigrationIds) }, t("queueRetryAllBtn"))) : null,
					migrationV.length > 0 ? h("div", { className: "wsm-list" },
						migrationV.map((it) => h("div", { className: "wsm-item", key: it.id },
							h("span", { className: "wsm-mono", title: it.sessionId }, it.title || shortId(it.sessionId)),
							h("span", { className: `wsm-badge ${it.state === "failed" ? "err" : "warn"}` }, it.state),
							h("span", { className: "wsm-cwd", title: it.lastError ?? "" }, it.lastError || `${t("previewTarget")}: ${it.targetWorkspaceId}`),
							!["done", "cancelled", "retrying"].includes(it.state)
								? h("button", { className: "wsm-btn small primary", disabled: busy, onClick: () => void migrationRetry(it) }, t("queueRetryBtn"))
								: null,
							!["done", "cancelled", "retrying"].includes(it.state)
								? h("button", { className: "wsm-btn small", disabled: busy, onClick: () => void migrationCancel(it) }, t("queueCancelBtn"))
								: null
						))
					) : null,
					scan && (scan.recoveryCount ?? 0) > 0
						? h("div", { className: "wsm-note", style: { color: "var(--dsw-alias-state-error-primary,#dc2626)", marginTop: "10px" } }, t("recoveryNote", { n: scan.recoveryCount }))
						: null,
					scan && orphaned.length === 0 && unregistered.length === 0 && items.length > 0 && (scan.recoveryCount ?? 0) === 0
						? h("div", { className: "wsm-note" }, t("allClear"))
						: null,
					scan && scan.ghosts.length > 0 ? h("div", { style: { marginTop: "4px" } },
						h(Caption, { text: `${t("ghostsTitle")} (${scan.ghosts.length})`, help: t("ghostsHelp") }),
						h("div", { className: "wsm-list" },
							scan.ghosts.slice(0, 20).map((g) => h("div", { className: "wsm-item", key: `${g.workspaceId}/${g.sessionId}` },
								h("span", { className: "wsm-badge" }, g.workspaceId.slice(0, 8)),
								h("span", { className: "wsm-mono" }, shortId(g.sessionId))
							))
						)
					) : null,
					note ? h("div", { className: "wsm-note" }, note) : null
				);
			}

			//#endregion

			// slots：设置页「会话救援」面板需要；未注入时访问 ctx.slots 会被宿主拒绝
			var inject = ["connection", "slots"];

			// 同一 bundle 被重复装载时（宿主热重载/重组）防止叠加实例。
			// 前一个实例在 teardown 里把它复位，因此"装载→卸载→再装载"仍能正常工作。
			let applied = false;
			let current = null;

			function apply(ctx) {
				if (applied) return current;
				applied = true;
				let active = true;
				const viewLifetime = new AbortController();
				// React releases its Provider reference after clearMain publishes absence,
				// not during clearMain itself. Reopening synchronously retains the removed
				// generation again. Wait for the Controller to retire that exact binding.
				const waitForViewRelease = (sessions, id, previous) => {
					const source = sessions.retainInfo?.(id);
					if (typeof source?.subscribe !== 'function') throw new Error('Session retention observation is unavailable');
					return new Promise((resolve, reject) => {
						let unsubscribe;
						let settled = false;
						const finish = (error) => {
							if (settled) return;
							settled = true;
							clearTimeout(timer);
							unsubscribe?.();
							viewLifetime.signal.removeEventListener('abort', aborted);
							error ? reject(error) : resolve();
						};
						const check = () => { if (sessions.binding(id) !== previous) finish(); };
						const aborted = () => finish(new Error('Plugin unloaded'));
						const timer = setTimeout(() => finish(new Error('Previous conversation is still retained')), 3000);
						unsubscribe = source.subscribe(check);
						viewLifetime.signal.addEventListener('abort', aborted, { once: true });
						if (viewLifetime.signal.aborted) aborted();
						else check();
					});
				};
				// 在 apply（上下文必然活跃）时立即捕获 connection 服务实例本身，而不是持有 ctx
				// 做惰性访问：桌面版会在热重载 / 客户端重组时废弃本插件的旧 fiber，此后
				// ctx.connection 会抛 "cannot get required service 'connection' in inactive context"
				//（cordis 对已失活 fiber 的 inject 属性一律拒绝）。捕获到的实例由提供方
				// 插件（dsh-client-connection）持有，不受本插件 fiber 存亡影响。
				let connection = null;
				try { connection = ctx.connection; } catch { /* 上下文未就绪：rpcCall 内兜底重取 */ }
				const rpcCall = async (endpoint, payload) => {
					if (!connection) {
						try { connection = ctx.connection; } catch { /* 仍然失活：走下面的友好报错 */ }
					}
					if (!connection) throw new Error(t("contextStale"));
					const migrating = endpoint === 'mover.move' || endpoint === 'mover.moveMany';
					let ui, currentId;
					try {
						ui = migrating ? ctx.get?.('uiWorkspace') : null;
						currentId = ui?.selection?.getSnapshot?.()?.sessionId;
					} catch { /* Optional view service may already be unloading. */ }
					try {
						return await connection.rpc.call(CHANNEL, endpoint, payload ?? {});
					} finally {
						// Official dispose emits api-session/removed. The client keeps that
						// flag permanently on its old Session, even after the host resumes it.
						// Release/reopen only the still-selected removed view via host APIs.
						// Also repair rollback failures; never steal a later user selection.
						if (active && currentId) {
							try {
								const sessions = ctx.get?.('sessions');
								const previous = sessions?.binding?.(currentId);
								if (ui.selection.getSnapshot()?.sessionId === currentId
									&& previous?.session?.getSnapshot?.()?.removed) {
									if (typeof ui.clearMain !== 'function' || typeof ui.openSession !== 'function') throw new Error('Session reopening is unavailable');
									ui.clearMain();
									await waitForViewRelease(sessions, currentId, previous);
									// Selection can change while React is releasing the old view.
									if (active && !ui.selection.getSnapshot()?.sessionId) {
										ui.openSession(currentId);
										const session = sessions.binding(currentId)?.session;
										await session?.open?.();
										const snapshot = session?.getSnapshot?.();
										if (!session || snapshot?.removed || snapshot?.openError) throw new Error('Session reopening failed');
									}
								}
							} catch (error) {
								console.debug('[workspace-mover] conversation reconnect failed:', error?.message ?? error);
								if (active) toast(t('reopenFailed'), true);
							}
						}
					}
				};
				let dragging = null; // {el, els, id, target} —— id/target 在 drop 阶段解析
				let wsCache = null; // {items, at}
				// —— drag autoscroll：工作区列表长时，拖到视口外的目标工作区，指针靠近滚动容器边缘即持续滚动 ——
				let autoscrollRaf = null;
				let autoscrollState = null; // { scroller, clientX, clientY }
				/** 从 el 向上找最近的可纵向滚动的祖先（侧栏滚动区），不依赖具体 class，与行定位的 ARIA 策略一致。 */
				function findScrollableAncestor(el) {
					let node = el && el.parentElement;
					while (node) {
						try {
							const oy = getComputedStyle(node).overflowY;
							if ((oy === "auto" || oy === "scroll") && node.scrollHeight > node.clientHeight + 1) return node;
						} catch { /* getComputedStyle 不可用时跳过 */ }
						node = node.parentElement;
					}
					return null;
				}
				/** 停止 autoscroll raf 并清空状态。 */
				function stopAutoscroll() {
					if (autoscrollRaf !== null) { cancelAnimationFrame(autoscrollRaf); autoscrollRaf = null; }
					autoscrollState = null;
				}
				/** 每次 dragover 调用：更新指针 Y + 滚动容器；靠近边缘则 raf 持续滚动，离开边缘则停。 */
				function startAutoscroll(scroller, clientX, clientY) {
					if (!scroller || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return stopAutoscroll();
					autoscrollState = { scroller, clientX, clientY };
					if (autoscrollRaf !== null) return; // 已在跑：tick 读最新 autoscrollState
					const tick = () => {
						autoscrollRaf = null;
						if (!dragging || !autoscrollState || !autoscrollState.scroller.isConnected) { stopAutoscroll(); return; }
						const sc = autoscrollState.scroller;
						const r = sc.getBoundingClientRect();
						const { clientX: x, clientY: y } = autoscrollState;
						if (x < r.left || x > r.right || y < r.top || y > r.bottom) return stopAutoscroll();
						const EDGE = Math.min(64, (r.bottom - r.top) / 3), STEP = 12;
						let delta = 0;
						if (y < r.top + EDGE) delta = -STEP;
						else if (y > r.bottom - EDGE) delta = STEP;
						if (!delta) return stopAutoscroll();
						const previous = sc.scrollTop;
						sc.scrollTop = Math.max(0, Math.min(sc.scrollHeight - sc.clientHeight, previous + delta));
						if (sc.scrollTop === previous) return stopAutoscroll();
						autoscrollRaf = requestAnimationFrame(tick);
					};
					autoscrollRaf = requestAnimationFrame(tick);
				}

				// 统一登记本插件挂到 document / window 上的监听器与 observer。
				// 必须成对释放：桌面版热重载会废弃旧 fiber 并重新装载客户端半，
				// 不释放就会叠加第二份监听器——重复确认框、重复 RPC，
				// 两份闭包还会互相擦掉对方的多选高亮。
				const disposers = [];
				disposers.push(stopAutoscroll);
				const listen = (type, fn, options) => {
					document.addEventListener(type, fn, options);
					disposers.push(() => document.removeEventListener(type, fn, options));
				};

				ensureStyle();

				// 状态仅作诊断：不硬性禁用拖拽（避免启动期竞态导致永久失效）。
				void rpcCall("mover.status").catch((err) => {
					console.warn("[workspace-mover] status probe failed (will retry per move):", err);
				});

				async function fetchWorkspaces(fresh = false) {
					if (!fresh && wsCache && Date.now() - wsCache.at < 3000) return wsCache.items;
					const res = await rpcCall("mover.workspaces");
					if (!res?.ok) throw new Error(res?.error?.message ?? "workspace list unavailable");
					wsCache = { items: res.value.items, at: Date.now() };
					return wsCache.items;
				}

				function clearHints() {
					for (const el of document.querySelectorAll(".wsm-drop-hint")) el.classList.remove("wsm-drop-hint");
				}

				//#region 插件自建多选（宿主侧边栏没有多选模型）
				// Ctrl/Cmd+点击加入/移出、Shift+点击组内范围选择；拖动任一选中行 = 整批拖动。
				// 选中集存行元素（判定同步、零延迟）；会话 id 在点击/投放时解析：
				// 优先走权威通道 rowSessionId（React fiber 上的 node.id），不可用时退化为
				// 「组内对齐 + 标题匹配」——且**匹配不上就不猜**，无法确认的行会被跳过并告知用户。
				let pickBadge = null;
				const pickedRows = new Set();
				let lastPickedRow = null;
				let scanCache = null;

				async function fetchScan() {
					if (scanCache && Date.now() - scanCache.at < 5000) return scanCache.value;
					const res = await rpcCall("mover.scan");
					if (!res?.ok) throw new Error(res?.error?.message ?? "scan unavailable");
					scanCache = { value: res.value, at: Date.now() };
					return scanCache.value;
				}

				function visibleTreeitems() {
					return [...document.querySelectorAll('div[role="treeitem"]')].filter((el) => el.offsetParent !== null);
				}

				function validPickedRows() {
					for (const el of [...pickedRows]) {
						if (!el.isConnected || el.offsetParent === null) pickedRows.delete(el);
					}
					return [...pickedRows];
				}

				function refreshPickVisuals() {
					for (const el of document.querySelectorAll(".wsm-picked")) el.classList.remove("wsm-picked");
					for (const el of document.querySelectorAll(".wsm-pick-badge")) el.remove();
					const rows = validPickedRows();
					if (rows.length === 0) {
						pickBadge?.remove(); pickBadge = null;
						return;
					}
					for (const row of rows) row.classList.add("wsm-picked");
					pickBadge?.remove();
					pickBadge = document.createElement("div");
					pickBadge.className = "wsm-batch-count";
					pickBadge.textContent = t("pickHint", { n: rows.length });
					document.body.appendChild(pickBadge);
				}

				function clearSelection(quiet) {
					pickedRows.clear();
					lastPickedRow = null;
					refreshPickVisuals();
					if (!quiet) toast(t("pickCleared"));
				}

				/** 组标题行 → 其下可见会话行（DOM 顺序）。 */
				function groupSessionRows(header) {
					const all = visibleTreeitems();
					const at = all.indexOf(header);
					if (at < 0) return [];
					let end = all.length;
					for (let i = at + 1; i < all.length; i++) {
						if (headerRow(all[i])) { end = i; break; }
					}
					return all.slice(at + 1, end).filter((el) => sessionRow(el));
				}

				/**
				 * 行元素 → 会话 id（权威通道）：官方 SessionNodeItem 渲染行时把整个
				 * node 对象（含 id）作为 prop 传入，dragstart 写入 dataTransfer 的
				 * 正是这个 node.id。沿 fiber 爬升取最近一个带 node.id 的组件 props，
				 * 不依赖任何顺序对齐——空白/归档会话被官方隐藏也不会错位。
				 */
				function rowSessionId(rowEl) {
					try {
						const fiberKey = Object.getOwnPropertyNames(rowEl).find((k) => k.startsWith("__reactFiber$"));
						if (!fiberKey) return null;
						for (let fiber = rowEl[fiberKey]; fiber; fiber = fiber.return) {
							const node = fiber.memoizedProps?.node;
							if (node && typeof node.id === "string" && node.id.length > 0
								&& (node.blank !== undefined || node.updatedAt !== undefined)) {
								return node.id;
							}
						}
					} catch { /* ignore */ }
					return null;
				}

				/**
				 * 把一组会话行对齐到 ws.sessionIds。仅在权威通道（rowSessionId）不可用时使用。
				 *
				 * 关键安全约定：**匹配不上就不猜**。旧实现在标题匹配失败时直接取
				 * `remaining` 里的下一个 id，而官方侧边栏会隐藏空白/归档行，于是整组错位一格、
				 * 批量拖拽会搬走另一组合法会话。现在无法确定的行一律计入 unresolved，
				 * 由调用方决定跳过还是中止。
				 *
				 * 返回 { map, unresolved }；map 为 row → id。
				 */
				async function mapGroupRows(ws, groupRows) {
					const titleOf = new Map();
					try {
						const scan = await fetchScan();
						for (const it of scan.items ?? []) titleOf.set(String(it.sessionId), String(it.title ?? "").replace(/\s+/g, " ").trim());
					} catch { /* scan 不可用时无法按标题匹配，只能精确匹配或放弃 */ }
					const remaining = (ws.sessionIds ?? []).map(String);
					const out = new Map();
					const unresolved = [];
					for (const row of groupRows) {
						if (remaining.length === 0) { unresolved.push(row); continue; }
						const text = (row.textContent ?? "").replace(/\s+/g, " ").trim();
						let hit = -1;
						if (text && text !== t("unnamedSession")) {
							// 先精确，再"标题被行文本包含"（行文本通常更短，只带徽章/时间）
							hit = remaining.findIndex((id) => titleOf.get(id) === text);
							if (hit < 0) {
								hit = remaining.findIndex((id) => {
									const tt = titleOf.get(id);
									return tt && tt.length > 0 && text.includes(tt);
								});
							}
						}
						if (hit < 0) { unresolved.push(row); continue; }
						const id = remaining.splice(hit, 1)[0];
						if (id === undefined) { unresolved.push(row); continue; }
						row.dataset.wsmId = id;
						out.set(row, id);
					}
					return { map: out, unresolved };
				}

				/** 解析单个行元素（含所在组）的会话 id；权威走 rowSessionId，失败退回组内对齐（不猜）。 */
				async function resolveRowId(rowEl) {
					const authoritative = rowSessionId(rowEl);
					if (authoritative) return authoritative;
					if (rowEl?.dataset?.wsmId) return rowEl.dataset.wsmId;
					const items = await fetchWorkspaces();
					const header = (() => {
						const all = visibleTreeitems();
						const at = all.indexOf(rowEl);
						for (let i = at - 1; i >= 0; i--) if (headerRow(all[i])) return all[i];
						return null;
					})();
					if (!header) return null;
					const ws = resolveWorkspace(header, items);
					if (!ws) return null;
					const { map } = await mapGroupRows(ws, groupSessionRows(header));
					return map.get(rowEl) ?? null;
				}

				// Ctrl/Cmd+点击：加入/移出；Shift+点击：组内范围选择。普通点击不干预。
				listen("click", async (e) => {
				const row = sessionRow(e.target);
				if (!row) return;
				const meta = e.ctrlKey || e.metaKey;
				if (!meta && !e.shiftKey) {
					// 普通点击会话行 = 官方跳转语义；顺带静默退出多选，避免残留"已选 X 个"
					if (pickedRows.size > 0) clearSelection(true);
					return;
				}
					e.preventDefault();
					e.stopImmediatePropagation();
					try {
						const items = await fetchWorkspaces();
						const header = (() => {
							const all = visibleTreeitems();
							const at = all.indexOf(row);
							for (let i = at - 1; i >= 0; i--) if (headerRow(all[i])) return all[i];
							return null;
						})();
						const ws = header ? resolveWorkspace(header, items) : null;
						if (!ws) return void toast(t("staleList"), true);
						const groupRows = groupSessionRows(header);
						const { map: mapping } = await mapGroupRows(ws, groupRows);
					if (meta) {
						if (pickedRows.has(row)) pickedRows.delete(row);
						else if (mapping.has(row) || rowSessionId(row)) {
								// 开始新一轮选择时自动带上当前打开的会话（官方仅给打开行标 aria-selected），
								// 免得"正开着 A、Ctrl+点 B"要多点一次 A
								if (pickedRows.size === 0) {
									const open = [...document.querySelectorAll('div[role="treeitem"][aria-selected="true"]')]
										.find((el) => el.offsetParent !== null && el !== row);
									if (open) pickedRows.add(open);
								}
								pickedRows.add(row);
								lastPickedRow = row;
							}
						} else if (e.shiftKey && lastPickedRow && groupRows.includes(lastPickedRow)) {
							const from = groupRows.indexOf(lastPickedRow);
							const to = groupRows.indexOf(row);
							for (const r of groupRows.slice(Math.min(from, to), Math.max(from, to) + 1)) {
							if (mapping.has(r) || rowSessionId(r)) pickedRows.add(r);
						}
					} else if (mapping.has(row) || rowSessionId(row)) {
							pickedRows.add(row);
							lastPickedRow = row;
						}
						refreshPickVisuals();
					} catch (err) {
						toast(t("failed", { msg: errMsg(err) }), true);
					}
				}, true);

				// Esc 清空多选：输入框聚焦时不清空（与 pickHint 的文案一致），
				// 也不消费事件——官方输入的取消行为不受影响。
				listen("keydown", (e) => {
					if (e.key !== "Escape" || pickedRows.size === 0) return;
					const el = document.activeElement;
					const tag = el?.tagName?.toLowerCase?.();
					if (el?.isContentEditable || tag === "input" || tag === "textarea" || tag === "select") return;
					clearSelection();
				});
				//#endregion

				/** 把 DOM 里第 i 个工作区标题行映射到注册表第 i 项（渲染顺序即注册表顺序）。 */
				function normalizeHeaderText(value) {
					return String(value ?? "").replace(/\s+/g, " ").trim();
				}

				function headerText(rowEl) {
					const ownText = (node) => {
						if (node !== rowEl && node?.getAttribute?.('role') === 'treeitem') return '';
						if (node?.nodeType === 3) return node.textContent ?? node._text ?? '';
						return [...(node?.childNodes ?? [])].map(ownText).join(' ');
					};
					return normalizeHeaderText([
						rowEl?.getAttribute?.("aria-label"),
						rowEl?.getAttribute?.("title"),
						ownText(rowEl)
					].filter(Boolean).join(" "));
				}

				function isUngroupedHeader(rowEl) {
					return /^(?:ungrouped|未分组)(?:\s|$)/i.test(headerText(rowEl));
				}

				function visibleWorkspaceHeaders() {
					return [...document.querySelectorAll('div[role="treeitem"][aria-expanded]')]
						.filter((el) => el.offsetParent !== null && !isUngroupedHeader(el));
				}

				/** 行标题文本是否命中某个注册表工作区的 title 或 path（大小写不敏感）。 */
				function headerMatchesWorkspace(text, item) {
					const lower = String(text ?? "").toLocaleLowerCase();
					const title = normalizeHeaderText(item?.title).toLocaleLowerCase();
					const path = normalizeHeaderText(item?.path).toLocaleLowerCase();
					return Boolean((title && lower.includes(title)) || (path && lower.includes(path)));
				}

				/**
				 * 行元素 → 注册表工作区。
				 * 只用**可自证**的凭据：标题/路径命中，或标题与路径同时为空时的序号等价
				 * （两者都无值意味着该实体没有可显示的标识，序号是唯一可用信息）。
				 * 官方侧边栏会隐藏目录已失效的分组，而 registry.list() 仍包含它们——
				 * 因此「DOM 第 i 项 = 注册表第 i 项」是错的，绝不能作为无条件兜底，
				 * 否则侧边栏少显示一项就会把会话搬进相邻分组。
				 */
				function resolveWorkspace(rowEl, items) {
					const list = Array.isArray(items) ? items : [];
					if (!rowEl) return null;
					// Read the rendered identity first: React may retain old fiber props after updates.
					const rowKey = rowEl.getAttribute?.('data-row-key');
					if (rowKey?.startsWith('workspace:')) {
						return list.find((item) => `workspace:${item.workspaceId}` === rowKey) ?? null;
					}
					if (isUngroupedHeader(rowEl)) return null;
					// DSH 0.2 ProjectRowItem carries the actual workspace ID in group props.
					// Prefer identity over visible text, which can contain nested session titles.
					try {
						const fiberKey = Object.getOwnPropertyNames(rowEl).find((key) => key.startsWith('__reactFiber$'));
						for (let fiber = fiberKey ? rowEl[fiberKey] : null; fiber; fiber = fiber.return) {
							const group = fiber.memoizedProps?.group;
							if (group && Object.hasOwn(group, 'workspaceId')) {
								return list.find((item) => item.workspaceId === group.workspaceId) ?? null;
							}
						}
					} catch { /* Older clients can use unique text evidence below. */ }
					const text = headerText(rowEl);
					const byText = list.filter((item) => headerMatchesWorkspace(text, item));
					if (byText.length === 1) return byText[0];
					if (byText.length > 1) {
						const labels = [rowEl.getAttribute?.('aria-label'), rowEl.getAttribute?.('title'), text]
							.map((value) => normalizeHeaderText(value).toLocaleLowerCase()).filter(Boolean);
						const exact = byText.filter((item) => [item.title, item.path].some((value) =>
							value && labels.includes(normalizeHeaderText(value).toLocaleLowerCase())));
						return exact.length === 1 ? exact[0] : null;
					}
					const unidentifiable = list.filter((item) => !normalizeHeaderText(item?.title) && !normalizeHeaderText(item?.path));
					if (unidentifiable.length === 1) return unidentifiable[0];
					return null;
				}

				// dragstart：只做「元素判定」——拖起已多选的行 = 整批拖动，否则单选。
				// id 一律留到 drop 阶段解析（dataTransfer 只携带拖起这一行的 id）。
				listen("dragstart", (e) => {
					try {
						const row = sessionRow(e.target);
						if (!row) { dragging = null; return; }
						const picked = validPickedRows();
						const els = picked.length > 1 && picked.includes(row) ? picked : [row];
						dragging = { els, el: row, id: null, target: null };
					} catch { dragging = null; }
				});

				listen("dragover", (e) => {
					clearHints();
					if (!dragging) return;
					// autoscroll：指针靠近侧栏滚动容器上下边缘时持续滚动，让远处目标工作区进入视口
					startAutoscroll(findScrollableAncestor(dragging.el), e.clientX, e.clientY);
					const header = headerRow(e.target);
					if (!header || isUngroupedHeader(header)) { dragging.target = null; return; }
					e.preventDefault(); // 允许在此投放（没有它 drop 根本不会触发）
					header.classList.add("wsm-drop-hint");
					if (!dragging.target || dragging.target.header !== header) {
						dragging.target = { header, workspaceId: null };
						void fetchWorkspaces().then((items) => {
							if (dragging?.target?.header !== header) return;
							const target = resolveWorkspace(header, items);
							dragging.target.workspaceId = target?.workspaceId ?? null;
						}).catch(() => { /* drop 阶段会再次解析并报告错误 */ });
					}
				}, true);

				listen("drop", async (e) => {
					const current = dragging;
					dragging = null;
					stopAutoscroll();
					clearHints();
					if (!current) return;
					const header = headerRow(e.target);
					if (!header || isUngroupedHeader(header)) return;
					// 只拦截「拖到某个工作区标题行」的场景；其余交还官方逻辑
					e.preventDefault();
					e.stopImmediatePropagation();

					// drop 事件的 dataTransfer 处于 readonly 模式，读取有保证（拖起这一行的 id）
					let draggedId = null;
					try {
						const transfer = e.dataTransfer;
						const candidates = [
							transfer?.getData("text/plain"),
							transfer?.getData("text/uri-list"),
							transfer?.getData("application/x-dsh-session-id")
						].filter(Boolean);
						draggedId = candidates.map((value) => String(value).trim().split(/[\r\n]/)[0]).find(Boolean) || null;
					} catch { draggedId = null; }
					if (!draggedId) {
						return void toast(t("failed", { msg: t("dragPayloadBad") }), true);
					}

					let workspace = null;
					let workspaceItems = [];
					try {
						let items = await fetchWorkspaces(true);
						workspaceItems = items;
						workspace = resolveWorkspace(header, items);
						if (!workspace) {
							wsCache = null;
							items = await fetchWorkspaces();
							workspaceItems = items;
							workspace = resolveWorkspace(header, items);
						}
					} catch (err) {
						return void toast(t("failed", { msg: errMsg(err) }), true);
					}
					if (!workspace) return void toast(t("staleList"), true);

					// ---- 组装移动清单：拖起行必有 id；多选行逐个经分组对齐解析 ----
					// 解析不出 id 的行**绝不猜测**（见 mapGroupRows 的安全约定）：
					// 要么整体中止，要么在确认框里如实说明跳过了几行。
					const picked = (current.els ?? [current.el]).filter((el) => el?.isConnected);
					const sessions = [];
					const seen = new Set();
					let unresolvedCount = 0;
					const push = (id, title) => {
						const key = String(id);
						if (!key || seen.has(key)) return;
						seen.add(key);
						sessions.push({ sessionId: key, sessionTitle: title || t("unnamedSession") });
					};
					if (picked.length > 1) {
						for (const el of picked) {
							if (el === current.el) continue; // 拖起行用 dataTransfer 的权威 id
							try {
								const id = await resolveRowId(el);
								if (id) push(id, rowTitle(el, id));
								else unresolvedCount += 1;
							} catch { unresolvedCount += 1; }
						}
					}
					// 权威 id 放首位；若某选中行被误映射到同一 id 会被去重吞掉
					const beforePush = sessions.length;
					push(draggedId, rowTitle(current.el, draggedId));
					if (sessions.length === beforePush) unresolvedCount += 1; // 连拖起行都没解析出来

					if (unresolvedCount > 0 && sessions.length === 0) {
						return void toast(t("idUnresolved"), true);
					}

					if (sessions.length > 50) {
						return void toast(t("failed", { msg: t("batchTooMany", { max: 50, n: sessions.length }) }), true);
					}

					// ---- 单选：原有确认与 mover.move 路径 ----
					if (sessions.length === 1) {
						const { sessionId } = sessions[0];
						let sessionTitle = sessions[0].sessionTitle;
						let preview = null;
						try {
							const res = await rpcCall("mover.preview", { sessionId, targetWorkspaceId: workspace.workspaceId });
							if (res?.ok) {
								preview = res.value;
								if (typeof preview?.title === 'string' && preview.title.trim()) sessionTitle = preview.title;
							}
						} catch (err) {
							console.debug("[workspace-mover] preview unavailable:", err?.message ?? err);
						}
						const choice = await confirmMove({ sessionId, sessionTitle, workspace, workspaces: workspaceItems, unresolvedCount, preview,
							loadPreview: async (targetWorkspaceId, mode) => {
								const res = await rpcCall('mover.preview', { sessionId, targetWorkspaceId, mode });
								if (!res?.ok || !res.value?.status) throw new Error(res?.error?.message ?? 'preview unavailable');
								return res.value;
							}
						});
						if (!choice) return;
						workspace = workspaceItems.find((item) => item.workspaceId === choice.targetWorkspaceId);
						try {
							const res = await rpcCall("mover.move", { sessionId, sessionTitle, targetWorkspaceId: workspace.workspaceId, mode: choice.mode, stopRunning: choice.stopRunning, allowQueue: false });
							if (res?.ok) {
								wsCache = null;
								scanCache = null;
								const movedIds = (res.value?.results ?? []).filter((item) => item?.ok).map((item) => item.sessionId).filter(Boolean);
								await reconcileWorkspaceProjection(ctx, workspace.workspaceId, movedIds.length > 0 ? movedIds : [sessionId]);
								toast(res.value?.queued ? t("queuedMove") : (res.value?.attached ? t("selfHealed") : t("done", { title: workspace.title })));
								scheduleRecencyFix(ctx, workspace.workspaceId, movedIds.length > 0 ? movedIds : [sessionId]);
								if (res.value?.restartHint) setTimeout(() => toast(t("restartHint"), true), 1200);
							} else {
								const msg = res?.error?.message ?? "unknown";
								if (res?.error?.code === "busy") {
									toast(res.error?.details?.queueTaskId ? t("queuedMove") : t('failed', { msg }), true);
									return;
								}
								const rolled = res?.error?.code === "rollback-failed" || /roll/i.test(msg);
								const text = (rolled ? t("rolledBack", { msg }) : t("failed", { msg }));
								toast(text, true);
							}
						} catch (err) {
							toast(t("failed", { msg: errMsg(err) }), true);
						}
						return;
					}

					// ---- 多选：批量确认 + mover.moveMany（逐条独立备份回滚）----
					let preview = null;
					try {
						const plans = (await Promise.all(sessions.map(async (item) => {
							const res = await rpcCall("mover.preview", { sessionId: item.sessionId, targetWorkspaceId: workspace.workspaceId });
							return res?.ok ? res.value : null;
						}))).filter(Boolean);
						const blocked = plans.filter((item) => item.status === "blocked").length;
						const queued = plans.filter((item) => item.status === "queued").length;
						const warnings = plans.flatMap((item) => item.warnings ?? []).filter(Boolean);
						preview = {
							...plans[0],
							running: plans.some((item) => item.running),
							status: blocked === plans.length && plans.length > 0 ? "blocked" : (blocked > 0 || queued > 0 ? "warning" : "safe"),
							source: { title: t("scannedN", { n: sessions.length }) },
							estimatedBackupBytes: plans.reduce((sum, item) => sum + Number(item.estimatedBackupBytes || 0), 0),
							warnings: [...new Set([...(blocked ? [`${blocked} blocked`] : []), ...(queued ? [`${queued} queued`] : []), ...warnings])]
						};
					} catch (err) {
						console.debug("[workspace-mover] batch preview unavailable:", err?.message ?? err);
					}
					const choice = await confirmMove({ workspace, batchCount: sessions.length, unresolvedCount, preview });
					if (!choice) return;
					try {
						const res = await rpcCall("mover.moveMany", { sessions, targetWorkspaceId: workspace.workspaceId, mode: choice.mode, stopRunning: choice.stopRunning, allowQueue: false });
						if (!res?.ok) {
							const msg = res?.error?.message ?? "unknown";
							const rolled = res?.error?.code === "rollback-failed" || /roll/i.test(msg);
							return void toast((rolled ? t("rolledBack", { msg }) : t("failed", { msg })), true);
						}
						const { movedCount, attachedCount, failedCount, queuedCount } = res.value ?? {};
						const okCount = (movedCount ?? 0) + (attachedCount ?? 0);
						const movedIds = (res.value?.results ?? []).filter((item) => item?.ok).map((item) => item.sessionId).filter(Boolean);
						await reconcileWorkspaceProjection(ctx, workspace.workspaceId, movedIds);
						let message = t("batchDone", { n: okCount });
						if ((failedCount ?? 0) > 0) message += t("batchFailTail", { n: failedCount });
						if ((queuedCount ?? 0) > 0) message += t("batchQueuedTail", { n: queuedCount });
						toast(message);
						clearSelection(true);
						scheduleRecencyFix(ctx, workspace.workspaceId, sessions.map((s) => s.sessionId));
					} catch (err) {
						toast(t("failed", { msg: errMsg(err) }), true);
					}
				}, true);

				listen("dragend", () => { dragging = null; stopAutoscroll(); clearHints(); });
				listen("dragleave", (e) => {
					if (autoscrollState && !autoscrollState.scroller.contains(e.relatedTarget)) stopAutoscroll();
				});

				// 整组迁移 + 分组合并：入口在官方组标题的「⋯」菜单（注入「整组迁移…」项）。
				// 不再拦截浏览器右键——官方菜单同样在右键/⋯按钮打开，拦截会与之冲突。

				/** 从指定标题行发起整组迁移；全部成员迁入且源分组已空时，提供删除空分组（= 合并）。 */
				async function runGroupMoveFlow(header) {
					try {
						const items = await fetchWorkspaces();
						const workspace = resolveWorkspace(header, items);
						if (!workspace) return void toast(t("groupMoveEmpty"), true);
						const ids = (workspace.sessionIds ?? []).map(String);
						if (ids.length === 0) return void toast(t("groupMoveEmpty"), true);
						const targetId = await confirmGroupMove({ workspace, workspaces: items, count: ids.length });
						if (!targetId) return;
						const res = await rpcCall("mover.moveMany", {
							sessions: ids.map((id) => ({ sessionId: id })),
							targetWorkspaceId: targetId
						});
						if (!res?.ok) {
							const msg = res?.error?.message ?? "unknown";
							const rolled = res?.error?.code === "rollback-failed" || /roll/i.test(msg);
							return void toast((rolled ? t("rolledBack", { msg }) : t("failed", { msg })), true);
						}
						const { movedCount, attachedCount, failedCount } = res.value ?? {};
						const okCount = (movedCount ?? 0) + (attachedCount ?? 0);
						const movedIds = (res.value?.results ?? []).filter((item) => item?.ok).map((item) => item.sessionId).filter(Boolean);
						await reconcileWorkspaceProjection(ctx, targetId, movedIds);
						let message = t("batchDone", { n: okCount });
						if ((failedCount ?? 0) > 0) message += t("batchFailTail", { n: failedCount });
						toast(message);
						scheduleRecencyFix(ctx, targetId, ids);
						// 合并：全部成员迁入且源分组已空时，提供删除空分组（逐级确认，失败不影响迁移结果）
						try {
							const fresh = await fetchWorkspaces();
							const source = fresh.find((w) => w.workspaceId === workspace.workspaceId);
							const targetTitle = fresh.find((w) => w.workspaceId === targetId)?.title ?? targetId;
							if (source && (source.sessionIds ?? []).length === 0
								&& window.confirm(t("mergeDeleteConfirm", { count: okCount, title: workspace.title, target: targetTitle }))) {
								// 官方 delete 成功即 resolve（void）、失败 reject
								await ctx.get?.("workspaces")?.delete?.(workspace.workspaceId);
								toast(t("mergeDone", { title: workspace.title }));
							}
						} catch { /* 合并删除为可选步骤，失败静默 */ }
					} catch (err) {
						toast(t("failed", { msg: errMsg(err) }), true);
					}
				}

				// 记录「⋯」按钮点击所在的标题行（标题行内唯一带 aria-label 的按钮），
				// 随后出现的菜单 portal 即属于这个分组；1 秒内未出现菜单则作废。
				let menuHeaderRow = null;
				listen("click", (e) => {
					const header = headerRow(e.target);
					if (!header) return;
					const btn = e.target.closest?.("button[aria-label]");
					if (!btn || !header.contains(btn)) return;
					menuHeaderRow = header;
					setTimeout(() => { menuHeaderRow = null; }, 1000);
				}, true);

				// 向官方菜单 portal 注入两项（克隆官方项的样式类，插在危险项之前）：
				// 「整组迁移…」= 批量移动 + 可选合并删除；「打开文件夹」= 系统文件管理器打开该分组目录。
				function injectGroupMoveItem(menu, items, header) {
					const model = items[0];
					const makeItem = (label, onClick) => {
						const el = document.createElement(model.tagName === "BUTTON" ? "button" : "div");
						el.type = "button";
						el.className = model.className;
						el.setAttribute("role", "menuitem");
						el.textContent = label;
						el.addEventListener("click", (e) => {
							e.preventDefault();
							e.stopPropagation();
							menuHeaderRow = null;
							// 关闭官方菜单：Escape + 菜单外部 pointerdown 双保险
							document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
							document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
							onClick();
						}, true);
						return el;
					};
					const groupItem = makeItem(t("groupMoveMenu"), () => void runGroupMoveFlow(header));
					const openItem = makeItem(t("openFolderMenu"), async () => {
						try {
							const list = await fetchWorkspaces();
							const ws = resolveWorkspace(header, list);
							if (!ws) return void toast(t("staleList"), true);
							const res = await rpcCall("mover.openFolder", { workspaceId: ws.workspaceId, path: ws.path });
							if (!res?.ok) toast(t("failed", { msg: res?.error?.message ?? "open failed" }), true);
						} catch (err) {
							toast(t("failed", { msg: errMsg(err) }), true);
						}
					});
					const danger = items.find((it) => /danger/i.test(it.className || ""));
					const anchor = danger && danger !== items[0] ? danger : items[items.length - 1];
					anchor.before(groupItem);
					groupItem.after(openItem);
				}

				const menuObserver = new MutationObserver((muts) => {
					if (!menuHeaderRow || !menuHeaderRow.isConnected) return;
					for (const m of muts) {
						for (const node of m.addedNodes) {
							if (!(node instanceof Element)) continue;
							const candidates = node.getAttribute?.("role") === "menu" ? [node]
								: [...(node.querySelectorAll?.('[role="menu"]') ?? [])];
							const menu = candidates[candidates.length - 1];
							if (!menu || menu.dataset.wsmInjected) continue;
							const items = [...menu.querySelectorAll('[role="menuitem"]')];
							if (items.length < 2) continue;
							menu.dataset.wsmInjected = "1";
							const header = menuHeaderRow;
							menuHeaderRow = null;
							injectGroupMoveItem(menu, items, header);
							return;
						}
					}
				});
				menuObserver.observe(document.body, { childList: true, subtree: true });
				disposers.push(() => { try { menuObserver.disconnect(); } catch { /* ignore */ } });

				// 诊断句柄：控制台用 window.__wsmDebug 检查「最近更新」排序修复通道（排障用）
				const priorDebug = window.__wsmDebug;
				try {
					window.__wsmDebug = {
						view: () => { const v = resolveViewStore(ctx); return v ? v.getSnapshot() : null; },
						resolveViewStore: () => resolveViewStore(ctx),
						fix: (id, moved) => scheduleRecencyFix(ctx, id, moved),
						rowId: (el) => rowSessionId(el),
						trash: () => rpcCall(CHANNEL, "mover.trash.list"),
						backups: () => rpcCall(CHANNEL, "mover.backups.list")
					};
				} catch { /* ignore */ }

				// 设置页入口由外层统一注册；这里只把运行时交给统一面板渲染。
				current = { ctx: ctx, rpcCall: rpcCall, Panel: RescuePanel };

				// teardown：宿主废弃本 fiber（桌面版热重载 / 客户端重组）时释放全部监听器。
				// 没有这一步，重新装载会叠加第二份监听器，且旧闭包连同 pickedRows /
				// dragging / 缓存永远不会被回收。
				if (typeof ctx.effect === "function") {
					ctx.effect(() => () => {
						active = false;
						viewLifetime.abort();
						applied = false;
						current = null;
						for (const dispose of disposers.splice(0)) {
							try { dispose(); } catch { /* 单个失败不影响其余 */ }
						}
						try { if (window.__wsmDebug && priorDebug === undefined) delete window.__wsmDebug; } catch { /* ignore */ }
					}, "workspace-mover: client listeners");
				}
				return current;
			}
			return { inject: inject, apply: apply, t: t };
		}

		function WorkspaceRenamePanel(props) {
			var rpcCall = props.rpcCall;
			var hideTitle = props && props.hideTitle === true;
			var useState = React.useState;
			var useEffect = React.useEffect;
			var itemsState = useState([]);
			var items = itemsState[0], setItems = itemsState[1];
			var idState = useState("");
			var workspaceId = idState[0], setWorkspaceId = idState[1];
			var nameState = useState("");
			var name = nameState[0], setName = nameState[1];
			var parentState = useState("");
			var parent = parentState[0], setParent = parentState[1];
			var busyState = useState(false);
			var busy = busyState[0], setBusy = busyState[1];
			var noteState = useState("");
			var note = noteState[0], setNote = noteState[1];
			var planState = useState(null);
			var plan = planState[0], setPlan = planState[1];

			var baseName = function (p) {
				var s = String(p || "").replace(/\/+$/, "");
				var i = s.lastIndexOf("/");
				return i >= 0 ? s.slice(i + 1) : s;
			};
			var parentOf = function (p) {
				var s = String(p || "").replace(/\/+$/, "");
				var i = s.lastIndexOf("/");
				return i > 0 ? s.slice(0, i) : "/";
			};
			var selected = items.find(function (it) { return it.workspaceId === workspaceId; }) || null;
			var target = selected && name.trim()
				? (parent.trim() ? parent.trim().replace(/\/+$/, "") : parentOf(selected.path)) + "/" + name.trim()
				: "";

			useEffect(function () {
				var alive = true;
				void (async function () {
					try {
						var res = await rpcCall("tidy.workspaceList");
						if (!alive) return;
						if (!res || !res.ok) throw new Error((res && res.error && res.error.message) || "workspace list unavailable");
						var list = (res.value && res.value.items) || [];
						setItems(list);
						if (list.length > 0) setWorkspaceId(function (prev) { return prev || list[0].workspaceId; });
					} catch (err) {
						if (alive) setNote(String((err && err.message) || err));
					}
				})();
				return function () { alive = false; };
			}, [rpcCall]);

			useEffect(function () {
				if (!selected) return;
				setName(baseName(selected.path));
				setParent(parentOf(selected.path));
				setPlan(null);
				setNote("");
			}, [workspaceId, items.length]);

			var call = async function (payload) {
				setBusy(true);
				setNote("");
				try {
					var res = await rpcCall("tidy.workspaceRename", payload);
					if (!res || !res.ok) {
						var msg = (res && res.error && res.error.message) || "rename failed";
						if (res && res.error && Array.isArray(res.error.details && res.error.details.blocked)) {
							msg += "\n" + res.error.details.blocked.map(function (b) { return b.sessionId + ": " + b.reason; }).join("\n");
						}
						throw new Error(msg);
					}
					setPlan(res.value);
					if (payload.confirm === true) {
						setItems(function (prev) {
							return prev.map(function (it) {
								return it.workspaceId === res.value.workspaceId
									? Object.assign({}, it, { path: res.value.to, title: res.value.title || it.title })
									: it;
							});
						});
						setParent(parentOf(res.value.to));
						setName(baseName(res.value.to));
						setNote(t("renameDone", { path: res.value.to }));
					}
					return res.value;
				} catch (err) {
					setNote(String((err && err.message) || err));
					return null;
				} finally {
					setBusy(false);
				}
			};

			var preview = function () {
				if (!selected || !name.trim()) return;
				void call({ workspaceId: selected.workspaceId, newName: name.trim(), newParent: parent.trim() || undefined, dryRun: true });
			};
			var apply = function () {
				if (!selected || !name.trim()) return;
				var confirmed = window.confirm(t("renameConfirm", { title: selected.title || selected.workspaceId, from: selected.path, to: target, n: (plan && plan.sessionCount) || 0 }));
				if (!confirmed) return;
				void call({ workspaceId: selected.workspaceId, newName: name.trim(), newParent: parent.trim() || undefined, confirm: true });
			};

			var rows = [];
			if (selected) {
				rows.push(h("div", { className: "wsm-row", key: "current" }, h("span", null, t("renameCurrent") + ": "), h("span", { className: "wsm-mono" }, selected.path)));
				rows.push(h("div", { className: "wsm-row", key: "name" },
					h("span", null, t("renameName") + ": "),
					h("input", { className: "wsm-input", value: name, placeholder: t("renameNamePh"), onChange: function (e) { setName(e.target.value); setPlan(null); } })
				));
				rows.push(h("div", { className: "wsm-row", key: "parent" },
					h("span", null, t("renameParent") + ": "),
					h("input", { className: "wsm-input", value: parent, placeholder: t("renameParentPh"), onChange: function (e) { setParent(e.target.value); setPlan(null); } })
				));
				rows.push(h("div", { className: "wsm-row", key: "target" }, h("span", null, t("renameTarget") + ": "), h("span", { className: "wsm-mono" }, target || "—")));
				rows.push(h("div", { className: "wsm-row", key: "actions" },
					h("button", { className: "wsm-btn small", disabled: busy || !name.trim(), onClick: preview }, busy ? t("renameBusy") : t("renamePreview")),
					h("button", { className: "wsm-btn small primary", disabled: busy || !name.trim(), onClick: apply }, t("renameApply"))
				));
				if (plan) {
					var missing = plan.missingFiles || [];
					rows.push(h("div", { className: "wsm-note", key: "plan" },
						t("renameSessions") + ": " + plan.sessionCount + " · " + t("renamePreview") + ": " + (plan.blocked && plan.blocked.length ? plan.blocked.length : 0) + "\n" +
						(missing.length ? t("renameMissing", { n: missing.length }) + ": " + missing.slice(0, 5).map(function (m) { return m.rel; }).join("、") + "\n" : "") +
						t("renameOpenNote")
					));
				}
			}
			return h("div", { className: "wsm-panel" },
				hideTitle ? null : h("h3", null, t("renameSection")),
				h("div", { className: "wsm-note" }, t("renameHelp")),
				items.length === 0
					? h("div", { className: "wsm-note" }, t("renameNoWorkspaces"))
					: h("div", { className: "wsm-row" },
						h("span", null, t("renameWorkspace") + ": "),
						h("select", { className: "wsm-select", value: workspaceId, onChange: function (e) { setWorkspaceId(e.target.value); } },
							items.map(function (it) { return h("option", { key: it.workspaceId, value: it.workspaceId }, (it.title || it.workspaceId) + " — " + it.path); })
						)
					),
				rows,
				note ? h("div", { className: "wsm-note", style: { color: /^✓/.test(note) ? "var(--dsw-alias-state-success-primary,#15803d)" : "var(--dsw-alias-state-error-primary,#dc2626)" } }, note) : null
			);
		}

		var HUB_TABS = [
			{ id: "tidy", labelKey: "tidySection" },
			{ id: "repair", labelKey: "rescueSection" },
			{ id: "rename", labelKey: "renameSection" }
		];

		// 设置页唯一入口：标题 + 分段标签 + 三块功能面板。
		// 子面板首次切到时才挂载，之后保持挂载只切换显隐，避免重复初始化或再次自动整理。
		function SessionWorkspacePanel(props) {
			var rpcCall = props.rpcCall;
			var rawRpcCall = props.rawRpcCall;
			var moverRuntime = props.moverRuntime;
			var moverError = props.moverError || "";
			var viewState = React.useState({ tab: "tidy", visited: { tidy: true } });
			var view = viewState[0];
			var setView = viewState[1];

			var selectTab = function (id) {
				setView(function (prev) {
					if (prev.visited[id]) return prev.tab === id ? prev : { tab: id, visited: prev.visited };
					var visited = Object.assign({}, prev.visited);
					visited[id] = true;
					return { tab: id, visited: visited };
				});
			};

			var onTabKeyDown = function (event, index) {
				var delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
				if (!delta) return;
				event.preventDefault();
				var nextIndex = (index + delta + HUB_TABS.length) % HUB_TABS.length;
				selectTab(HUB_TABS[nextIndex].id);
				var container = event.currentTarget.parentElement;
				var buttons = container ? container.querySelectorAll('[role="tab"]') : [];
				if (buttons && buttons[nextIndex] && typeof buttons[nextIndex].focus === "function") buttons[nextIndex].focus();
			};

			var tabs = HUB_TABS.map(function (tab, index) {
				var active = view.tab === tab.id;
				return h("button", {
					key: tab.id,
					id: PANEL_ID + "-tab-" + tab.id,
					type: "button",
					role: "tab",
					className: "swp-tab",
					"aria-selected": active ? "true" : "false",
					"aria-controls": PANEL_ID + "-panel-" + tab.id,
					tabIndex: active ? 0 : -1,
					onClick: function () { selectTab(tab.id); },
					onKeyDown: function (event) { onTabKeyDown(event, index); }
				}, t(tab.labelKey));
			});

			var panes = [
				{
					id: "tidy",
					content: view.visited.tidy ? h(TidyPanel, { rpcCall: rpcCall, embedded: true, hideTitle: true }) : null
				},
				{
					id: "repair",
					content: view.visited.repair
						? (moverRuntime && moverRuntime.Panel
							? h(moverRuntime.Panel, { rpcCall: moverRuntime.rpcCall, ctx: moverRuntime.ctx, hideTitle: true })
							: h("div", { className: "wsm-note" }, t("hubUnavailable") + (moverError ? " — " + moverError : "")))
						: null
				},
				{
					id: "rename",
					content: view.visited.rename ? h(WorkspaceRenamePanel, { rpcCall: rawRpcCall, hideTitle: true }) : null
				}
			];

			return h("div", { className: "swp" }, [
				h("div", { key: "head", className: "swp-head" }, [
					h("h2", { key: "title", className: "swp-title" }, t("hubTitle")),
					h("div", { key: "sub", className: "swp-sub" }, t("hubSubtitle")),
					h("div", { key: "tabs", className: "swp-tabs", role: "tablist", "aria-label": t("hubTitle") }, tabs)
				]),
				h("div", { key: "panes", className: "swp-panes" }, panes.map(function (pane) {
					var active = view.tab === pane.id;
					return h("div", {
						key: pane.id,
						id: PANEL_ID + "-panel-" + pane.id,
						role: "tabpanel",
						"aria-labelledby": PANEL_ID + "-tab-" + pane.id,
						className: "swp-pane",
						hidden: !active
					}, pane.content);
				}))
			]);
		}

		function apply(ctx, moverRuntime, moverError) {
			var connection = ctx.connection;
			var rpcCall = makeRpc(connection);
			var rawRpcCall = async function (endpoint, payload) {
				return await connection.rpc.call(CHANNEL, endpoint, payload || {});
			};
			try { ensureTidyCss(); } catch (err) { /* 样式注入失败不影响注册 */ }

			// 设置页左侧只注册一个入口：会话整理 / 会话修复 / 工作区改名 都在统一面板内
			ctx.slots.inject(SETTINGS_SLOT, function () {
				return ctx.slots.register({
					name: SETTINGS_SLOT,
					id: PANEL_ID,
					order: 60,
					label: t("hubTitle"),
					registrant: PANEL_ID
				}, function () {
					return h(SessionWorkspacePanel, {
						rpcCall: rpcCall,
						rawRpcCall: rawRpcCall,
						moverRuntime: moverRuntime,
						moverError: moverError
					});
				});
			});


			// 工作区标题旁的「整理」按钮 + 右下角进度浮窗
			try {
				var card = mountProgressCard(rpcCall);
				var disposeButton = mountHeaderButton(rpcCall, function () { card.run(); });
				ctx.effect(function () {
					return function () {
						if (disposeButton) disposeButton();
						if (card && typeof card.dispose === "function") card.dispose();
					};
				}, "session-tidy.header");
			} catch (err) {
				// 注入失败不影响面板
				if (typeof console !== "undefined" && console.error) console.error("[session-tidy] header button failed", err);
			}
		}

		var mover = createMoverClient();
		var t = mover.t;
		inject = inject.concat(mover.inject.filter(function (key) { return inject.indexOf(key) < 0; }));
		var applyTidy = apply;
		apply = function (ctx) {
			var moverRuntime = null;
			var moverError = "";
			try {
				moverRuntime = mover.apply(ctx);
			} catch (err) {
				moverError = String((err && err.message) || err);
				if (typeof console !== "undefined" && console.error) console.error("[session-tidy] workspace mover mount failed", err);
			}
			applyTidy(ctx, moverRuntime, moverError);
		};

		var plugin = { inject: inject, apply: apply };
		if (typeof module !== "undefined" && module) module.exports = plugin;
		return plugin;
	}
});
