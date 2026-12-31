/**
 * dsh-ria client half: one sidebar entry that opens the full-width Ria
 * dashboard in the main content area, plus chat/settings chips injected into
 * the "阿汐・Ria" sidebar row (visible while the sidebar is expanded) for the
 * Ria Chat session and the DSH Settings `ria` section.
 *
 * Mirrors the previous Ria entry shape: a `sidebar.panellist` icon named
 * "阿汐・Ria" selects a keyed `main` panel showing the dashboard; the bubble
 * chip validates or creates the Ria Chat session and navigates to it. The
 * browser artifact is copied to dist/client.js by scripts/build.mjs.
 */
window.__ModuleLoader__.load({
  id: "dsh-ria",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    var React = require("react");

    var API = "/plugins/dsh-ria/api";
    var PANEL_ID = "ria";
    var ENTRY_LABEL = "阿汐・Ria";
    var DASHBOARD_LABEL = "Ria 看板";
    var SETTINGS_LABEL = "Ria 设置";
    var SETTINGS_SECTION_ID = "ria";
    var SETTINGS_SECTION_LABEL = "阿汐・Ria";

    var LABEL_COLOR = "var(--dsw-alias-label-primary, #111827)";
    var MUTED_COLOR = "var(--dsw-alias-label-secondary, #666)";
    var BORDER_COLOR = "var(--dsw-alias-border-l3, #d9dee7)";
    var ERROR_COLOR = "var(--dsw-alias-state-error-primary, #c33)";
    var SUCCESS_COLOR = "var(--dsw-alias-state-success-primary, #1a7f37)";
    var SURFACE_COLOR = "var(--dsw-alias-bg-layer-2, #f8fafc)";

    // Same mark as docs/icon.svg, inlined so the client bundle stays self-contained.
    function RiaIcon(props) {
      var size = props && typeof props.size === "number" ? props.size : 18;
      return React.createElement(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 24 24",
          fill: "currentColor",
          "aria-hidden": "true",
          style: { display: "block" }
        },
        React.createElement("path", {
          fill: "currentColor",
          fillRule: "evenodd",
          d: "M2.450,18.467 C5.343,18.568 7.319,15.553 8.539,13.059 C9.903,10.275 10.798,7.602 13.899,6.275 C16.774,5.045 20.523,7.834 18.485,10.384 C18.308,7.422 14.689,7.344 12.508,9.057 C10.655,10.513 9.707,13.504 10.629,15.795 C11.595,18.194 14.568,19.323 16.944,18.504 C19.203,17.725 21.241,15.176 21.250,12.883 C19.765,14.717 17.647,15.302 15.408,14.245 C13.340,13.268 12.945,10.412 15.067,9.207 C16.241,8.541 17.857,9.454 17.465,10.997 C17.342,11.480 17.443,11.692 17.906,11.539 C20.415,10.711 20.278,7.219 18.148,5.931 C15.777,4.499 12.015,5.334 10.212,7.802 C8.745,9.808 7.779,12.076 6.588,14.289 C5.645,16.040 4.136,17.444 2.450,18.467 Z M13.140,9.559 C12.341,10.901 12.193,12.550 13.050,13.788 C13.896,15.010 15.380,15.626 16.862,15.888 C15.375,16.739 12.749,15.700 11.943,13.973 C11.955,15.770 14.040,16.850 15.575,16.984 C17.317,17.136 18.738,15.764 20.160,14.904 C19.256,16.565 17.293,17.787 15.439,17.979 C13.553,18.174 11.494,16.560 11.137,14.715 C10.790,12.927 11.493,10.533 13.140,9.559 Z"
        })
      );
    }

    var CHAT_ICON_PATHS = ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"];
    var SETTINGS_ICON_PATHS = ["M4 7h9", "M17 7h3", "M4 17h3", "M11 17h9"];

    function api(path, method, payload) {
      var init = {
        method: method || "GET",
        credentials: "same-origin"
      };
      if (init.method !== "GET") {
        init.headers = { "x-dsh-ria": "1" };
      }
      if (payload !== undefined) {
        init.headers = init.headers || {};
        init.headers["content-type"] = "application/json";
        init.body = JSON.stringify(payload);
      }
      return fetch(API + path, init).then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (body) {
          if (!response.ok) throw new Error(body.error || "HTTP " + response.status);
          return body;
        });
      });
    }

    function messageOf(error) {
      return String(error && error.message ? error.message : error);
    }

    function formatTime(value) {
      if (typeof value !== "number" || !isFinite(value)) return "—";
      try {
        return new Date(value).toLocaleString();
      } catch (_error) {
        return String(value);
      }
    }

    function labelOf(map, key) {
      if (key === undefined || key === null || key === "") return "—";
      return map[key] || String(key);
    }

    var STATUS_LABELS = { open: "待派发", running: "执行中", blocked: "阻塞", done: "已完成", failed: "失败", cancelled: "已取消" };
    var RESOLUTION_LABELS = { done: "已完成", failed: "失败", cancelled: "已取消" };
    var MODE_LABELS = { dispatch: "派单", observe: "关注", unfollowed: "已取关" };
    var PROFILE_LABELS = { unprofiled: "未画像", profiling: "摸底中", ready: "已画像" };
    var CHANNEL_LABELS = { "wechat-claw": "微信 Claw", "qq-bot": "QQ 机器人" };
    var CHANNEL_PHASE_LABELS = { stopped: "已停止", starting: "启动中", running: "运行中", awaiting_login: "等待登录", error: "异常" };
    var LOGIN_PHASE_LABELS = { idle: "未开始", pending: "等待扫码", scanned: "已扫码", expired: "二维码已过期", confirmed: "登录成功", error: "登录失败" };

    var PAGE_BASE_STYLE = {
      padding: "24px 28px",
      color: LABEL_COLOR,
      fontSize: "13px",
      lineHeight: "1.6",
      width: "100%",
      height: "100%",
      flex: "1 1 0",
      minHeight: 0,
      overflowY: "auto",
      overflowX: "hidden",
      boxSizing: "border-box",
      overscrollBehavior: "contain"
    };
    var PAGE_STYLE = Object.assign({ maxWidth: "1180px" }, PAGE_BASE_STYLE);
    var DASHBOARD_PAGE_STYLE = PAGE_BASE_STYLE;
    var CARD_STYLE = { border: "1px solid " + BORDER_COLOR, borderRadius: "8px", padding: "14px", background: SURFACE_COLOR, marginBottom: "14px" };
    var H2_STYLE = { margin: "0 0 4px", fontSize: "20px", fontWeight: 600 };
    var H3_STYLE = { margin: "0 0 10px", fontSize: "15px", fontWeight: 600 };
    var MUTED_STYLE = { color: MUTED_COLOR, fontSize: "12px" };
    var ERROR_STYLE = { color: ERROR_COLOR, marginTop: "8px" };
    var SUCCESS_STYLE = { color: SUCCESS_COLOR, marginTop: "8px" };
    var INPUT_STYLE = { padding: "5px 7px", border: "1px solid " + BORDER_COLOR, borderRadius: "5px", background: "transparent", color: LABEL_COLOR, fontSize: "13px", minWidth: "180px", boxSizing: "border-box" };
    var BUTTON_STYLE = { padding: "5px 10px", border: "1px solid " + BORDER_COLOR, borderRadius: "5px", background: "transparent", color: LABEL_COLOR, cursor: "pointer", fontSize: "12px", marginRight: "6px", marginTop: "4px" };
    var MODAL_OVERLAY_STYLE = { position: "fixed", top: 0, right: 0, bottom: 0, left: 0, zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: "24px", background: "rgba(15, 23, 42, 0.45)", boxSizing: "border-box" };
    var MODAL_CARD_STYLE = { width: "min(780px, 100%)", maxHeight: "88vh", overflowY: "auto", border: "1px solid " + BORDER_COLOR, borderRadius: "10px", padding: "18px", background: "var(--dsw-alias-bg-layer-1, #fff)", color: LABEL_COLOR, boxSizing: "border-box", boxShadow: "0 18px 48px rgba(15, 23, 42, 0.22)" };
    var DETAIL_GRID_STYLE = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "10px 14px", marginTop: "12px" };
    var DETAIL_PRE_STYLE = { margin: 0, padding: "8px 10px", border: "1px solid " + BORDER_COLOR, borderRadius: "6px", background: SURFACE_COLOR, color: LABEL_COLOR, fontSize: "12px", lineHeight: "1.55", whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: "260px", overflowY: "auto" };
    // DSH's row trailing slot owns margin-left:auto and reserves the
    // absolute-positioned unpin button area (especially on hover). Place the
    // chips before that slot and take over the auto margin while attached, so
    // the trailing slot always stays between the chips and the unpin button.
    var SIDEBAR_CHIP_GROUP_STYLE = "display:inline-flex;align-items:center;gap:6px;margin-left:auto;flex:0 0 auto;min-width:0;";
    var SIDEBAR_CHIP_STYLE = "display:inline-flex;align-items:center;justify-content:center;width:19px;height:19px;padding:0;margin-left:0;border:1px solid var(--dsw-alias-border-l3, #d1d5db);border-radius:999px;color:var(--dsw-alias-label-secondary, #666);cursor:pointer;flex:0 0 auto;background:transparent;box-sizing:border-box;";

    var chatSessionCache = { id: null, ensuring: null, opening: null };

    async function ensureChatSession() {
      if (chatSessionCache.id !== null) return chatSessionCache.id;
      if (chatSessionCache.ensuring === null) {
        chatSessionCache.ensuring = api("/chat/ensure", "POST")
          .then(function (body) {
            if (!body || !body.chatSessionId) throw new Error("The host did not return a Ria session id");
            var sessionId = String(body.chatSessionId);
            chatSessionCache.id = sessionId;
            return sessionId;
          })
          .finally(function () { chatSessionCache.ensuring = null; });
      }
      return chatSessionCache.ensuring;
    }

    // DSH's openSession() resolves against the session catalog. Try it first so
    // an already-known session never triggers a full catalog refresh; only an
    // unknown/reclaimed session falls back to one refresh and retry.
    async function openKnown(ctx, sessionId) {
      try {
        await ctx.uiWorkspace.openSession(sessionId);
      } catch (error) {
        var sessions = ctx.sessions;
        if (!sessions || typeof sessions.refresh !== "function") throw error;
        await sessions.refresh();
        await ctx.uiWorkspace.openSession(sessionId);
      }
    }

    function openRiaChat(ctx) {
      if (chatSessionCache.opening !== null) return chatSessionCache.opening;
      chatSessionCache.opening = (async function () {
        try {
          var sessionId = chatSessionCache.id !== null ? chatSessionCache.id : await ensureChatSession();
          await openKnown(ctx, sessionId);
        } catch (error) {
          if (chatSessionCache.id === null) throw error;
          // The backend may point at a session that was archived/reclaimed
          // since it was cached. Clear it and re-ensure once.
          chatSessionCache.id = null;
          var freshId = await ensureChatSession();
          await openKnown(ctx, freshId);
        }
      })().finally(function () { chatSessionCache.opening = null; });
      return chatSessionCache.opening;
    }

    function errorBox(message, onRetry) {
      return React.createElement(
        "div",
        { style: CARD_STYLE },
        React.createElement("div", { style: { color: ERROR_COLOR } }, message),
        onRetry
          ? React.createElement("button", { type: "button", style: BUTTON_STYLE, onClick: onRetry }, "重试")
          : null
      );
    }

    function panelSection(title, children) {
      return React.createElement(
        "section",
        { style: CARD_STYLE },
        React.createElement("h3", { style: H3_STYLE }, title),
        children
      );
    }

    function dataTable(headers, rows, options) {
      var head = React.createElement(
        "thead",
        null,
        React.createElement(
          "tr",
          null,
          headers.map(function (header, index) {
            return React.createElement(
              "th",
              { key: index, style: { textAlign: "left", padding: "6px 8px", borderBottom: "1px solid " + BORDER_COLOR, color: MUTED_COLOR, fontWeight: 500, whiteSpace: "nowrap" } },
              header
            );
          })
        )
      );
      var body = React.createElement(
        "tbody",
        null,
        rows.length === 0
          ? React.createElement(
              "tr",
              null,
              React.createElement("td", { colSpan: headers.length, style: { padding: "10px 8px", color: MUTED_COLOR } }, "暂无数据")
            )
          : rows.map(function (row, rowIndex) {
              var rowProps = { key: rowIndex };
              if (options && typeof options.rowProps === "function") {
                var extraProps = options.rowProps(rowIndex);
                if (extraProps) {
                  Object.keys(extraProps).forEach(function (name) {
                    rowProps[name] = extraProps[name];
                  });
                }
              }
              return React.createElement(
                "tr",
                rowProps,
                row.map(function (cell, cellIndex) {
                  return React.createElement(
                    "td",
                    { key: cellIndex, style: { padding: "6px 8px", borderBottom: "1px solid " + BORDER_COLOR, verticalAlign: "top" } },
                    cell
                  );
                })
              );
            })
      );
      return React.createElement(
        "div",
        { style: { overflowX: "auto" } },
        React.createElement("table", { style: { width: "100%", borderCollapse: "collapse", fontSize: "12px" } }, head, body)
      );
    }

    function detailField(label, value) {
      var text = value === null || value === undefined || value === "" ? "—" : String(value);
      return React.createElement(
        "div",
        { style: { minWidth: 0 } },
        React.createElement("div", { style: MUTED_STYLE }, label),
        React.createElement("div", { style: { wordBreak: "break-word" } }, text)
      );
    }

    function detailBlock(label, content, emptyText) {
      var text = content === null || content === undefined || content === "" ? (emptyText || "—") : String(content);
      return React.createElement(
        "div",
        { style: { marginTop: "12px" } },
        React.createElement("div", { style: Object.assign({}, MUTED_STYLE, { marginBottom: "4px" }) }, label),
        React.createElement("pre", { style: DETAIL_PRE_STYLE }, text)
      );
    }

    function checkRow(label, control, hint) {
      return React.createElement(
        "label",
        { key: fieldElementKey(control, label), style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "8px", flexWrap: "wrap" } },
        control,
        React.createElement("span", null, label),
        hint ? React.createElement("span", { style: MUTED_STYLE }, hint) : null
      );
    }

    function fieldRow(label, control, hint) {
      return React.createElement(
        "label",
        { key: fieldElementKey(control, label), style: { display: "flex", flexDirection: "column", gap: "4px", marginBottom: "10px", minWidth: "200px" } },
        React.createElement("span", { style: { fontSize: "12px", color: LABEL_COLOR } }, label),
        control,
        hint ? React.createElement("span", { style: MUTED_STYLE }, hint) : null
      );
    }

    function fieldElementKey(control, fallback) {
      var props = control && control.props;
      if (props) {
        if (props["data-field"] !== undefined && props["data-field"] !== null) return String(props["data-field"]);
        if (props.name !== undefined && props.name !== null) return String(props.name);
      }
      return String(fallback);
    }

    function checkboxInput(name, checked, onChange) {
      return React.createElement("input", {
        type: "checkbox",
        name: name,
        "data-field": name,
        checked: checked === true,
        onChange: function (event) { onChange(event.target.checked === true); }
      });
    }

    function selectInput(name, value, options, onChange) {
      return React.createElement(
        "select",
        { name: name, "data-field": name, value: value, style: INPUT_STYLE, onChange: function (event) { onChange(event.target.value); } },
        options.map(function (option) {
          return React.createElement("option", { key: option[0], value: option[0] }, option[1]);
        })
      );
    }

    function numberInput(name, value, min, onChange) {
      return React.createElement("input", {
        type: "number",
        name: name,
        "data-field": name,
        min: min,
        value: value,
        style: INPUT_STYLE,
        onChange: function (event) {
          var raw = String(event.target.value);
          if (raw.trim().length === 0) return;
          var parsed = Number(raw);
          if (!isFinite(parsed)) return;
          onChange(parsed);
        }
      });
    }

    function textInput(name, value, placeholder, onChange) {
      return React.createElement("input", {
        type: "text",
        name: name,
        "data-field": name,
        value: value === undefined || value === null ? "" : value,
        placeholder: placeholder || "",
        style: INPUT_STYLE,
        onChange: function (event) { onChange(event.target.value); }
      });
    }

    function textAreaInput(name, value, rows, onChange) {
      return React.createElement("textarea", {
        name: name,
        "data-field": name,
        rows: rows,
        value: value === undefined || value === null ? "" : value,
        style: Object.assign({}, INPUT_STYLE, { minHeight: "64px", fontFamily: "inherit" }),
        onChange: function (event) { onChange(event.target.value); }
      });
    }

    function formGrid(children) {
      return React.createElement(
        "div",
        { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: "4px 18px", alignItems: "start" } },
        children
      );
    }

    function channelName(channelId) {
      return CHANNEL_LABELS[channelId] || String(channelId);
    }

    function buildSettingsPatch(previous, next) {
      var keys = ["observeAutoApprove", "approvalPolicy", "contextAssist", "allowHighRiskSessionOps", "logRetentionDays", "style", "reflection", "channels"];
      var patch = {};
      for (var index = 0; index < keys.length; index += 1) {
        var key = keys[index];
        if (JSON.stringify(previous[key]) !== JSON.stringify(next[key])) patch[key] = next[key];
      }
      return patch;
    }

    function settingsNavigationOf(ctx) {
      if (!ctx) return null;
      // Without declaring settingsNavigation in this plugin's inject list,
      // reading it as a property throws; ctx.get() is the supported
      // inject-free accessor for the same service.
      if (typeof ctx.get === "function") {
        var service = ctx.get("settingsNavigation");
        if (service && typeof service.open === "function") return service;
      }
      try {
        if (ctx.settingsNavigation && typeof ctx.settingsNavigation.open === "function") return ctx.settingsNavigation;
      } catch (_error) {
        // Service access without inject is rejected by Cordis.
      }
      return null;
    }

    function openSettingsSection(ctx, sectionId) {
      var navigation = settingsNavigationOf(ctx);
      if (!navigation) return false;
      try {
        navigation.open({ section: sectionId });
        return true;
      } catch (_error) {
        return false;
      }
    }

    function DashboardPage() {
      var requestRef = React.useRef(0);
      var mountedRef = React.useRef(true);
      var state = React.useState({ phase: "loading", data: null, error: "" });
      var view = state[0];
      var setView = state[1];

      function load() {
        var requestId = requestRef.current + 1;
        requestRef.current = requestId;
        setView(function (previous) {
          return { phase: "loading", data: previous ? previous.data : null, error: "" };
        });
        api("/dashboard")
          .then(function (body) {
            if (!mountedRef.current || requestRef.current !== requestId) return;
            setView({ phase: "ready", data: body, error: "" });
          })
          .catch(function (failure) {
            if (!mountedRef.current || requestRef.current !== requestId) return;
            setView({ phase: "error", data: null, error: messageOf(failure) });
          });
      }

      React.useEffect(function () {
        mountedRef.current = true;
        load();
        return function () {
          mountedRef.current = false;
          requestRef.current += 1;
        };
      }, []);

      var selectedTicketState = React.useState(null);
      var selectedTicketId = selectedTicketState[0];
      var setSelectedTicketId = selectedTicketState[1];
      var detailState = React.useState({ phase: "idle", ticketId: null, data: null, error: "" });
      var detailView = detailState[0];
      var setDetailView = detailState[1];
      var detailRequestRef = React.useRef(0);
      var logState = React.useState({ phase: "idle", ticketId: null, open: false, data: null, error: "" });
      var logView = logState[0];
      var setLogView = logState[1];
      var logRequestRef = React.useRef(0);

      function closeTicketDetail() {
        detailRequestRef.current += 1;
        logRequestRef.current += 1;
        setSelectedTicketId(null);
      }

      function loadTicketDetail(ticketId) {
        var requestId = detailRequestRef.current + 1;
        detailRequestRef.current = requestId;
        setDetailView({ phase: "loading", ticketId: ticketId, data: null, error: "" });
        api("/dashboard/tickets/" + encodeURIComponent(ticketId))
          .then(function (body) {
            if (!mountedRef.current || detailRequestRef.current !== requestId) return;
            setDetailView({ phase: "ready", ticketId: ticketId, data: body, error: "" });
          })
          .catch(function (failure) {
            if (!mountedRef.current || detailRequestRef.current !== requestId) return;
            setDetailView({ phase: "error", ticketId: ticketId, data: null, error: messageOf(failure) });
          });
      }

      function loadTicketLog(ticketId) {
        var requestId = logRequestRef.current + 1;
        logRequestRef.current = requestId;
        setLogView(function (previous) {
          return {
            phase: "loading",
            ticketId: ticketId,
            open: true,
            data: previous && previous.ticketId === ticketId ? previous.data : null,
            error: ""
          };
        });
        api("/dashboard/tickets/" + encodeURIComponent(ticketId) + "/log")
          .then(function (body) {
            if (!mountedRef.current || logRequestRef.current !== requestId) return;
            setLogView({ phase: "ready", ticketId: ticketId, open: true, data: body, error: "" });
          })
          .catch(function (failure) {
            if (!mountedRef.current || logRequestRef.current !== requestId) return;
            setLogView(function (previous) {
              return {
                phase: "error",
                ticketId: ticketId,
                open: true,
                data: previous && previous.ticketId === ticketId ? previous.data : null,
                error: messageOf(failure)
              };
            });
          });
      }

      function openTicketDetail(ticketId) {
        logRequestRef.current += 1;
        setSelectedTicketId(ticketId);
        setLogView({ phase: "idle", ticketId: ticketId, open: false, data: null, error: "" });
        loadTicketDetail(ticketId);
      }

      function toggleTicketLog() {
        if (selectedTicketId === null) return;
        if (logView.open) {
          setLogView(function (previous) {
            return Object.assign({}, previous, { open: false });
          });
          return;
        }
        if (logView.phase === "ready" || logView.phase === "loading") {
          setLogView(function (previous) {
            return Object.assign({}, previous, { open: true });
          });
          return;
        }
        loadTicketLog(selectedTicketId);
      }

      React.useEffect(function () {
        if (selectedTicketId === null) return undefined;
        function handleKeyDown(event) {
          if (event && event.key === "Escape") closeTicketDetail();
        }
        document.addEventListener("keydown", handleKeyDown);
        return function () {
          document.removeEventListener("keydown", handleKeyDown);
        };
      }, [selectedTicketId]);

      var header = React.createElement(
        "div",
        { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", marginBottom: "14px" } },
        React.createElement(
          "div",
          null,
          React.createElement("h2", { style: H2_STYLE }, DASHBOARD_LABEL),
          React.createElement("div", { style: MUTED_STYLE }, "只读工作区、会话、工单与记忆摘要")
        ),
        React.createElement(
          "div",
          { style: { display: "flex", alignItems: "center", gap: "6px" } },
          React.createElement(
            "button",
            { type: "button", style: BUTTON_STYLE, "data-action": "refresh-dashboard", disabled: view.phase === "loading", onClick: load },
            view.phase === "loading" ? "刷新中…" : "刷新"
          )
        )
      );

      if (view.phase === "loading" && !view.data) {
        return React.createElement(
          "div",
          { "data-ria-dashboard-page": "1", style: DASHBOARD_PAGE_STYLE },
          header,
          React.createElement("div", { style: MUTED_STYLE }, "正在加载看板…")
        );
      }
      if (view.phase === "error") {
        return React.createElement("div", { "data-ria-dashboard-page": "1", style: DASHBOARD_PAGE_STYLE }, header, errorBox(view.error, load));
      }

      var data = view.data || {};
      var ticketCounts = (data.tickets && data.tickets.counts) || {};
      var workspaces = data.workspaces || { total: 0, items: [] };
      var sessions = data.sessions || { total: 0, enrolled: 0, items: [] };
      var tickets = data.tickets || { total: 0, counts: {}, recent: [] };
      var topics = data.topics || { total: 0, items: [] };
      var plans = data.plans || { total: 0, items: [] };
      var cognitions = data.cognitions || { total: 0, active: 0, pendingReview: 0, important: 0, items: [] };

      var summary = [
        ["工作区", workspaces.total, ""],
        ["受管会话", sessions.total, sessions.enrolled + " 已纳管"],
        ["工单", tickets.total, "执行中 " + (ticketCounts.running || 0)],
        ["主题", topics.total, ""],
        ["计划", plans.total, ""],
        ["记忆", cognitions.total, "活跃 " + cognitions.active + " / 待审 " + cognitions.pendingReview + " / 重要 " + cognitions.important]
      ];
      var summaryCards = React.createElement(
        "div",
        { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))", gap: "10px", marginBottom: "14px" } },
        summary.map(function (item, index) {
          return React.createElement(
            "div",
            { key: index, style: { border: "1px solid " + BORDER_COLOR, borderRadius: "8px", padding: "12px", background: SURFACE_COLOR } },
            React.createElement("div", { style: MUTED_STYLE }, item[0]),
            React.createElement("div", { style: { fontSize: "22px", fontWeight: 600 } }, item[1]),
            item[2] ? React.createElement("div", { style: MUTED_STYLE }, item[2]) : null
          );
        })
      );

      var statusOrder = ["open", "running", "blocked", "done", "failed", "cancelled"];
      var ticketStatusRow = React.createElement(
        "div",
        { style: { marginBottom: "8px", color: MUTED_COLOR, fontSize: "12px" } },
        statusOrder.map(function (status, index) {
          return React.createElement(
            "span",
            { key: status, style: { display: "inline-block", marginRight: "12px", marginTop: "4px" } },
            labelOf(STATUS_LABELS, status) + " " + (ticketCounts[status] || 0)
          );
        })
      );

      var ticketRows = (tickets.recent || []).map(function (ticket) {
        return [
          React.createElement("code", null, ticket.ticketId),
          React.createElement("span", null, labelOf(STATUS_LABELS, ticket.status)),
          ticket.inspector ? React.createElement("span", { style: MUTED_STYLE }, "内部") : "",
          ticket.goalPreview || "",
          ticket.executorId ? React.createElement("code", null, ticket.executorId) : "—",
          formatTime(ticket.updatedAt)
        ];
      });
      var ticketTableOptions = {
        rowProps: function (rowIndex) {
          var ticket = (tickets.recent || [])[rowIndex];
          if (!ticket) return {};
          return {
            "data-ria-ticket-row": ticket.ticketId,
            tabIndex: 0,
            title: "点击查看工单详情",
            style: { cursor: "pointer" },
            onClick: function () { openTicketDetail(ticket.ticketId); },
            onKeyDown: function (event) {
              if (event && (event.key === "Enter" || event.key === " ")) {
                if (typeof event.preventDefault === "function") event.preventDefault();
                openTicketDetail(ticket.ticketId);
              }
            }
          };
        }
      };
      var workspaceRows = (workspaces.items || []).map(function (workspace) {
        return [
          workspace.name,
          workspace.driverId,
          workspace.cwd,
          labelOf(PROFILE_LABELS, workspace.profileStatus),
          workspace.activeProfileTicketId ? React.createElement("code", null, workspace.activeProfileTicketId) : "—",
          formatTime(workspace.updatedAt)
        ];
      });
      var sessionRows = (sessions.items || []).map(function (session) {
        return [
          session.title,
          session.driverId,
          labelOf(MODE_LABELS, session.mode),
          session.archived ? "已归档" : session.enrolled ? "已纳管" : "未纳管",
          (session.tags || []).join("、") || "—",
          formatTime(session.updatedAt)
        ];
      });
      var topicRows = (topics.items || []).map(function (topic) {
        return [
          topic.title,
          topic.ticketCount,
          formatTime(topic.updatedAt)
        ];
      });
      var planRows = (plans.items || []).map(function (plan) {
        return [
          plan.displayTitle,
          plan.status,
          plan.triggerKind || "—",
          plan.ticketCount,
          formatTime(plan.updatedAt)
        ];
      });
      var cognitionRows = (cognitions.items || []).map(function (cognition) {
        return [
          React.createElement(
            "span",
            null,
            cognition.title,
            cognition.important ? React.createElement("span", { style: { color: ERROR_COLOR, marginLeft: "6px" } }, "重要") : null
          ),
          cognition.scope,
          labelOf({ preference: "偏好", rule: "规则", fact: "事实", experience: "经验" }, cognition.kind),
          labelOf({ pending_review: "待审", active: "活跃", retired: "已归档" }, cognition.status),
          cognition.source,
          formatTime(cognition.updatedAt)
        ];
      });

      var ticketDetailModal = null;
      if (selectedTicketId !== null) {
        var activeDetail = detailView.ticketId === selectedTicketId
          ? detailView
          : { phase: "loading", ticketId: selectedTicketId, data: null, error: "" };
        var activeLog = logView.ticketId === selectedTicketId
          ? logView
          : { phase: "idle", ticketId: selectedTicketId, open: false, data: null, error: "" };
        var detailBody = React.createElement("div", { style: MUTED_STYLE }, "正在加载工单详情…");
        if (activeDetail.phase === "error") {
          detailBody = React.createElement(
            "div",
            null,
            React.createElement("div", { style: { color: ERROR_COLOR } }, "工单详情加载失败：" + activeDetail.error),
            React.createElement(
              "button",
              { type: "button", style: BUTTON_STYLE, "data-action": "retry-ticket-detail", onClick: function () { loadTicketDetail(selectedTicketId); } },
              "重试"
            )
          );
        } else if (activeDetail.phase === "ready" && !activeDetail.data) {
          detailBody = React.createElement("div", { style: MUTED_STYLE }, "未找到工单详情");
        } else if (activeDetail.phase === "ready" && activeDetail.data) {
          var detail = activeDetail.data;
          var resolution = detail.resolution;
          var resolutionLines = [];
          if (resolution) {
            resolutionLines.push("结果：" + labelOf(RESOLUTION_LABELS, resolution.outcome));
            if (resolution.summary) resolutionLines.push("摘要：" + resolution.summary);
            if (resolution.reason) resolutionLines.push("原因：" + resolution.reason);
            if (resolution.deliverables && resolution.deliverables.length > 0) {
              resolutionLines.push("交付物：\n" + resolution.deliverables.join("\n"));
            }
          }
          var resolutionText = resolutionLines.join("\n");
          var blockerText = [detail.blockerCode, detail.blockerMessage].filter(function (part) { return part !== null && part !== undefined && part !== ""; }).join("：");
          var workspaceText = detail.workspaceName ? detail.workspaceName + " · " + detail.workspaceCwd : detail.workspaceCwd;
          var topicText = detail.topicTitle ? detail.topicTitle + " · " + detail.topicId : detail.topicId;
          var planText = detail.planId ? (detail.planTitle ? detail.planTitle + " · " + detail.planId : detail.planId) : "—";
          var reviewText = detail.reviewedBy
            ? (detail.reviewedBy === "user" ? "用户" : "自动线程") + (detail.reviewedAt ? " · " + formatTime(detail.reviewedAt) : "")
            : (detail.reviewedAt ? formatTime(detail.reviewedAt) : "—");
          var typeText = (detail.inspector ? "内部" : "普通") + " / " + (detail.origin === "observed" ? "观察" : "派发");
          var attempts = detail.attempts || [];
          var attemptRows = attempts.map(function (attempt) {
            return [
              attempt.attemptNo,
              React.createElement("code", null, attempt.executorId),
              attempt.trigger,
              attempt.outcome,
              formatTime(attempt.startedAt),
              formatTime(attempt.finishedAt),
              [attempt.error, attempt.summary].filter(function (part) { return part !== null && part !== undefined && part !== ""; }).join(" / ") || "—"
            ];
          });
          var attemptsNote = detail.attemptCount > attempts.length
            ? React.createElement("div", { style: Object.assign({}, MUTED_STYLE, { marginBottom: "4px" }) }, "共 " + detail.attemptCount + " 次，仅显示最近 " + attempts.length + " 次")
            : null;
          detailBody = React.createElement(
            "div",
            null,
            React.createElement(
              "div",
              { style: DETAIL_GRID_STYLE },
              detailField("状态", labelOf(STATUS_LABELS, detail.status)),
              detailField("类型", typeText),
              detailField("执行者", detail.executorId ? React.createElement("code", null, detail.executorId) : "—"),
              detailField("驱动", detail.driverId),
              detailField("工作区", workspaceText),
              detailField("访问模式", detail.accessMode === "write" ? "读写" : "只读"),
              detailField("主题", topicText),
              detailField("计划", planText),
              detailField("创建时间", formatTime(detail.createdAt)),
              detailField("更新时间", formatTime(detail.updatedAt)),
              detailField("完成时间", formatTime(detail.finishedAt)),
              detailField("复核", reviewText)
            ),
            detailBlock("目标", detail.goal, "（无目标）"),
            detailBlock("验收标准", detail.acceptance, "（未填写）"),
            detailBlock("计划说明", detail.planNotes, "（无）"),
            detailBlock("最近回复", detail.latestReply, "（暂无回复）"),
            detailBlock("结论", resolutionText, "（暂无结论）"),
            detailBlock("阻塞", blockerText, "（无）"),
            detail.retryNote ? detailBlock("重试说明", detail.retryNote, "（无）") : null,
            React.createElement(
              "div",
              { style: { marginTop: "14px" } },
              React.createElement("div", { style: Object.assign({}, MUTED_STYLE, { marginBottom: "4px" }) }, "尝试记录（" + detail.attemptCount + "）"),
              attemptsNote,
              dataTable(["序号", "执行者", "触发", "结果", "开始", "结束", "错误 / 摘要"], attemptRows)
            )
          );
        }

        var logExpanded = activeLog.open === true;
        var logBody = null;
        if (logExpanded) {
          if (activeLog.phase === "error") {
            logBody = React.createElement(
              "div",
              { style: { marginTop: "8px" } },
              React.createElement("div", { style: { color: ERROR_COLOR } }, "日志加载失败：" + activeLog.error),
              React.createElement(
                "button",
                { type: "button", style: BUTTON_STYLE, "data-action": "retry-ticket-log", onClick: function () { loadTicketLog(selectedTicketId); } },
                "重试"
              )
            );
          } else if (activeLog.phase === "ready") {
            var logEvents = (activeLog.data && activeLog.data.events) || [];
            if (logEvents.length === 0) {
              logBody = React.createElement("div", { style: Object.assign({}, MUTED_STYLE, { marginTop: "8px" }) }, "暂无执行日志");
            } else {
              var logRows = logEvents.map(function (entry) {
                return [
                  entry.seq,
                  React.createElement("code", null, entry.type),
                  entry.actor || "—",
                  formatTime(entry.at),
                  entry.summary || "—"
                ];
              });
              logBody = React.createElement(
                "div",
                { style: { marginTop: "8px" } },
                activeLog.data && activeLog.data.truncated
                  ? React.createElement("div", { style: Object.assign({}, MUTED_STYLE, { marginBottom: "4px" }) }, "共 " + activeLog.data.total + " 条，仅显示最近 " + logEvents.length + " 条")
                  : null,
                dataTable(["序号", "事件", "执行者", "时间", "摘要"], logRows)
              );
            }
          } else {
            logBody = React.createElement("div", { style: Object.assign({}, MUTED_STYLE, { marginTop: "8px" }) }, "正在加载日志…");
          }
        }
        var logSection = React.createElement(
          "div",
          { style: { marginTop: "14px", paddingTop: "12px", borderTop: "1px solid " + BORDER_COLOR } },
          React.createElement(
            "div",
            { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px" } },
            React.createElement(
              "div",
              null,
              React.createElement("div", { style: H3_STYLE }, "执行日志（Log）"),
              React.createElement("div", { style: MUTED_STYLE }, "工单事件摘要，默认折叠；展开时按需加载")
            ),
            React.createElement(
              "button",
              {
                type: "button",
                style: BUTTON_STYLE,
                "data-action": "toggle-ticket-log",
                "aria-expanded": logExpanded ? "true" : "false",
                onClick: toggleTicketLog
              },
              logExpanded ? "收起日志" : "展开日志"
            )
          ),
          logBody
        );
        ticketDetailModal = React.createElement(
          "div",
          {
            "data-ria-ticket-overlay": "1",
            style: MODAL_OVERLAY_STYLE,
            onClick: function (event) {
              if (!event || event.target === event.currentTarget) closeTicketDetail();
            }
          },
          React.createElement(
            "div",
            {
              role: "dialog",
              "aria-modal": "true",
              "aria-label": "工单详情",
              "data-ria-ticket-detail": "1",
              style: MODAL_CARD_STYLE,
              onClick: function (event) {
                if (event && typeof event.stopPropagation === "function") event.stopPropagation();
              }
            },
            React.createElement(
              "div",
              { style: { display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "12px" } },
              React.createElement(
                "div",
                null,
                React.createElement("h3", { style: Object.assign({}, H3_STYLE, { marginBottom: "2px" }) }, "工单详情"),
                React.createElement("code", null, selectedTicketId)
              ),
              React.createElement(
                "button",
                { type: "button", style: BUTTON_STYLE, "data-action": "close-ticket-detail", onClick: closeTicketDetail },
                "关闭"
              )
            ),
            detailBody,
            logSection
          )
        );
      }

      return React.createElement(
        "div",
        { "data-ria-dashboard-page": "1", style: DASHBOARD_PAGE_STYLE },
        header,
        summaryCards,
        panelSection("最近工单", React.createElement("div", null, ticketStatusRow, dataTable(["工单", "状态", "类型", "目标摘要", "执行者", "更新时间"], ticketRows, ticketTableOptions))),
        panelSection("工作区", dataTable(["名称", "驱动", "目录", "画像状态", "当前摸底单", "更新时间"], workspaceRows)),
        panelSection("受管会话", dataTable(["标题", "驱动", "模式", "状态", "标签", "更新时间"], sessionRows)),
        panelSection("主题", dataTable(["标题", "工单数", "更新时间"], topicRows)),
        panelSection("计划", dataTable(["标题", "状态", "触发", "工单数", "更新时间"], planRows)),
        panelSection("记忆", dataTable(["标题", "范围", "类型", "状态", "来源", "更新时间"], cognitionRows)),
        ticketDetailModal
      );
    }

    function svgNode(doc, tag, attributes) {
      var node = doc.createElementNS("http://www.w3.org/2000/svg", tag);
      Object.keys(attributes).forEach(function (name) {
        node.setAttribute(name, attributes[name]);
      });
      return node;
    }

    function sidebarChipIcon(doc, kind) {
      var svg = svgNode(doc, "svg", {
        width: "12",
        height: "12",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "2",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        "aria-hidden": "true"
      });
      var paths = kind === "chat" ? CHAT_ICON_PATHS : SETTINGS_ICON_PATHS;
      paths.forEach(function (d) {
        svg.appendChild(svgNode(doc, "path", { d: d }));
      });
      if (kind === "settings") {
        svg.appendChild(svgNode(doc, "circle", { cx: "15", cy: "7", r: "2" }));
        svg.appendChild(svgNode(doc, "circle", { cx: "9", cy: "17", r: "2" }));
      }
      return svg;
    }

    function sidebarChip(doc, spec) {
      var chip = doc.createElement("span");
      chip.setAttribute("role", "button");
      chip.setAttribute("tabindex", "0");
      chip.setAttribute("data-action", spec.action);
      chip.setAttribute("aria-label", spec.label);
      chip.title = spec.title;
      chip.style.cssText = SIDEBAR_CHIP_STYLE;
      chip.appendChild(sidebarChipIcon(doc, spec.icon));
      function hover(on) {
        chip.style.background = on
          ? "var(--dsw-alias-interactive-bg-hover, rgba(148, 163, 184, 0.18))"
          : "transparent";
      }
      chip.addEventListener("mouseenter", function () { hover(true); });
      chip.addEventListener("mouseleave", function () { hover(false); });
      function activate(event) {
        if (event && typeof event.preventDefault === "function") event.preventDefault();
        if (event && typeof event.stopPropagation === "function") event.stopPropagation();
        spec.onClick();
      }
      chip.addEventListener("click", activate);
      chip.addEventListener("keydown", function (event) {
        if (event && (event.key === "Enter" || event.key === " ")) activate(event);
      });
      return chip;
    }

    // DSH 0.4 renders panel icons inside the row button and only renders the
    // row title while the sidebar is expanded. Mirror the previous Ria
    // client: inject a chip group before the row trailing slot (which keeps
    // the unpin button clear), and remove it when the row has no title
    // (collapsed sidebar) so the 36px rail stays clean.
    function installRiaSidebarChips(row, ctx) {
      if (!row || typeof row.querySelector !== "function") return null;
      var doc = row.ownerDocument || (typeof document !== "undefined" ? document : null);
      if (!doc || typeof doc.createElement !== "function") return null;
      var chipGroup = doc.createElement("span");
      chipGroup.setAttribute("data-ria-chip-group", "1");
      chipGroup.style.cssText = SIDEBAR_CHIP_GROUP_STYLE;
      chipGroup.appendChild(sidebarChip(doc, {
        action: "open-chat",
        label: "打开 Ria 聊天",
        title: "Ria 聊天",
        icon: "chat",
        onClick: function () { openRiaChat(ctx).catch(function () { /* next click retries */ }); }
      }));
      chipGroup.appendChild(sidebarChip(doc, {
        action: "open-settings",
        label: "打开 Ria 设置",
        title: "Ria 设置",
        icon: "settings",
        onClick: function () { openSettingsSection(ctx, SETTINGS_SECTION_ID); }
      }));
      var trailing = null;
      var trailingMargin = null;
      function restoreTrailingMargin() {
        if (trailing !== null && trailing.style) {
          trailing.style.marginLeft = trailingMargin === null ? "" : trailingMargin;
        }
        trailing = null;
        trailingMargin = null;
      }
      function currentTrailing() {
        var node = row.querySelector('[class*="panelTrailing"]');
        return node && node.parentElement === row ? node : null;
      }
      function place() {
        var title = row.querySelector('[class*="panelTitle"]');
        if (!title) {
          chipGroup.remove();
          restoreTrailingMargin();
          return;
        }
        var nextTrailing = currentTrailing();
        if (nextTrailing !== trailing) {
          restoreTrailingMargin();
          trailing = nextTrailing;
          trailingMargin = trailing && trailing.style ? trailing.style.marginLeft : null;
          if (trailing && trailing.style) trailing.style.marginLeft = "0";
        }
        if (
          chipGroup.parentElement !== row
          || (trailing !== null && chipGroup.nextElementSibling !== trailing)
        ) {
          if (trailing !== null) row.insertBefore(chipGroup, trailing);
          else row.appendChild(chipGroup);
        }
      }
      place();
      var Observer = typeof MutationObserver === "function" ? MutationObserver : null;
      var observer = Observer ? new Observer(place) : null;
      if (observer) observer.observe(row, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
      return function () {
        if (observer) observer.disconnect();
        chipGroup.remove();
        restoreTrailingMargin();
      };
    }

    function RiaPanelEntry(props) {
      var ctx = props && props.ctx;
      var glyphRef = React.useRef(null);
      React.useEffect(function () {
        var glyph = glyphRef.current;
        if (!glyph || typeof glyph.closest !== "function") return;
        var row = glyph.closest("button") || glyph.closest('[role="button"]');
        if (!row) return;
        return installRiaSidebarChips(row, ctx);
      }, [ctx]);
      return React.createElement(
        "span",
        { ref: glyphRef, style: { display: "inline-flex", alignItems: "center" } },
        React.createElement(RiaIcon, { size: props && props.size })
      );
    }

    function SettingsPage() {
      var settingsState = React.useState({ phase: "loading", value: null, error: "" });
      var settingsView = settingsState[0];
      var setSettingsView = settingsState[1];
      var channelsState = React.useState({ loading: true, items: [], error: "" });
      var channelsView = channelsState[0];
      var setChannelsView = channelsState[1];
      var loginState = React.useState({});
      var loginViews = loginState[0];
      var setLoginViews = loginState[1];
      var busyState = React.useState({});
      var busy = busyState[0];
      var setBusy = busyState[1];
      var noticeState = React.useState("");
      var notice = noticeState[0];
      var setNotice = noticeState[1];
      var actionErrorState = React.useState("");
      var actionError = actionErrorState[0];
      var setActionError = actionErrorState[1];
      var savedRef = React.useRef(null);
      var unmountedRef = React.useRef(false);
      var loginEpochRef = React.useRef({});

      function isBusyKey(key) {
        return busy && busy[key] === true;
      }

      function setBusyKey(key, active) {
        setBusy(function (previous) {
          var next = Object.assign({}, previous || {});
          if (active) next[key] = true;
          else delete next[key];
          return next;
        });
      }

      function isChannelBusy(channelId) {
        var prefix = channelId + ":";
        var keys = Object.keys(busy || {});
        for (var index = 0; index < keys.length; index += 1) {
          if (keys[index] === prefix + "poll") continue;
          if (keys[index].indexOf(prefix) === 0) return true;
        }
        return false;
      }

      function bumpLoginEpoch(channelId) {
        var epochs = loginEpochRef.current || {};
        var next = (epochs[channelId] || 0) + 1;
        epochs[channelId] = next;
        loginEpochRef.current = epochs;
        return next;
      }

      function currentLoginEpoch(channelId) {
        var epochs = loginEpochRef.current || {};
        return epochs[channelId] || 0;
      }

      function loadSettings() {
        setSettingsView({ phase: "loading", value: null, error: "" });
        return api("/settings")
          .then(function (body) {
            if (unmountedRef.current) return;
            savedRef.current = body;
            setSettingsView({ phase: "ready", value: body, error: "" });
          })
          .catch(function (failure) {
            if (unmountedRef.current) return;
            setSettingsView({ phase: "error", value: null, error: messageOf(failure) });
          });
      }

      function loadChannels() {
        return api("/channels")
          .then(function (body) {
            if (unmountedRef.current) return;
            setChannelsView({ loading: false, items: Array.isArray(body.channels) ? body.channels : [], error: "" });
          })
          .catch(function (failure) {
            if (unmountedRef.current) return;
            setChannelsView({ loading: false, items: [], error: messageOf(failure) });
          });
      }

      function setLoginFor(channelId, view) {
        setLoginViews(function (previous) {
          var next = Object.assign({}, previous);
          next[channelId] = view;
          return next;
        });
      }

      function pollChannelLogin(channelId) {
        if (isBusyKey(channelId + ":poll") || isBusyKey(channelId + ":login")) return Promise.resolve();
        var epoch = bumpLoginEpoch(channelId);
        setBusyKey(channelId + ":poll", true);
        return api("/channels/" + encodeURIComponent(channelId) + "/login/poll", "POST")
          .then(function (view) {
            if (unmountedRef.current || currentLoginEpoch(channelId) !== epoch) return;
            setLoginFor(channelId, view);
            if (view && view.phase === "confirmed") {
              setNotice("通道登录成功");
              setActionError("");
              loadChannels();
            }
          })
          .catch(function (failure) {
            if (unmountedRef.current || currentLoginEpoch(channelId) !== epoch) return;
            setLoginFor(channelId, { channelId: channelId, phase: "error", error: messageOf(failure) });
            setActionError(messageOf(failure));
          })
          .finally(function () {
            if (!unmountedRef.current) setBusyKey(channelId + ":poll", false);
          });
      }

      function startChannelLogin(channelId) {
        if (isBusyKey(channelId + ":login")) return;
        var epoch = bumpLoginEpoch(channelId);
        setBusyKey(channelId + ":login", true);
        setActionError("");
        setNotice("");
        api("/channels/" + encodeURIComponent(channelId) + "/login", "POST")
          .then(function (view) {
            if (unmountedRef.current || currentLoginEpoch(channelId) !== epoch) return;
            setLoginFor(channelId, view);
            if (view && view.phase === "confirmed") {
              setNotice("通道登录成功");
              loadChannels();
            }
          })
          .catch(function (failure) {
            if (unmountedRef.current || currentLoginEpoch(channelId) !== epoch) return;
            setActionError(messageOf(failure));
          })
          .finally(function () {
            if (!unmountedRef.current) setBusyKey(channelId + ":login", false);
          });
      }

      function channelAction(channelId, action, payload, successMessage) {
        var key = channelId + ":" + action;
        if (isBusyKey(key)) return;
        if (action === "logout") bumpLoginEpoch(channelId);
        setBusyKey(key, true);
        setActionError("");
        setNotice("");
        api("/channels/" + encodeURIComponent(channelId) + "/" + action, "POST", payload)
          .then(function () {
            if (unmountedRef.current) return;
            if (action === "logout") {
              setLoginFor(channelId, { channelId: channelId, phase: "idle" });
            }
            if (successMessage) setNotice(successMessage);
            return loadChannels();
          })
          .catch(function (failure) {
            if (unmountedRef.current) return;
            setActionError(messageOf(failure));
          })
          .finally(function () {
            if (!unmountedRef.current) setBusyKey(key, false);
          });
      }

      function toggleChannelPause(channel) {
        var nextPaused = channel.paused !== true;
        channelAction(channel.channelId, "pause", { paused: nextPaused }, nextPaused ? "已暂停推送" : "已恢复推送");
      }

      function updateSettings(mutator) {
        setSettingsView(function (previous) {
          if (!previous.value) return previous;
          var next = JSON.parse(JSON.stringify(previous.value));
          mutator(next);
          return { phase: previous.phase, value: next, error: previous.error };
        });
      }

      function setTop(key, value) {
        updateSettings(function (draft) { draft[key] = value; });
      }

      function setStyle(key, value) {
        updateSettings(function (draft) {
          draft.style = draft.style || {};
          draft.style[key] = value;
        });
      }

      function setReflection(key, value) {
        updateSettings(function (draft) {
          draft.reflection = draft.reflection || {};
          draft.reflection[key] = value;
        });
      }

      function setAudit(key, value) {
        updateSettings(function (draft) {
          draft.reflection = draft.reflection || {};
          draft.reflection.audit = draft.reflection.audit || {};
          draft.reflection.audit[key] = value;
        });
      }

      function setChannels(key, value) {
        updateSettings(function (draft) {
          draft.channels = draft.channels || {};
          draft.channels[key] = value;
        });
      }

      function saveSettings() {
        if (!settingsView.value || isBusyKey("settings:save")) return;
        var patch = savedRef.current
          ? buildSettingsPatch(savedRef.current, settingsView.value)
          : settingsView.value;
        if (Object.keys(patch).length === 0) {
          setNotice("没有需要保存的更改");
          setActionError("");
          return;
        }
        setBusyKey("settings:save", true);
        setNotice("");
        setActionError("");
        setSettingsView(function (previous) {
          return { phase: previous.phase, value: previous.value, error: "" };
        });
        api("/settings", "PATCH", patch)
          .then(function (body) {
            if (unmountedRef.current) return;
            savedRef.current = body;
            setSettingsView({ phase: "ready", value: body, error: "" });
            setNotice("设置已保存");
            loadChannels();
          })
          .catch(function (failure) {
            if (unmountedRef.current) return;
            setSettingsView(function (previous) {
              return { phase: previous.phase, value: previous.value, error: messageOf(failure) };
            });
          })
          .finally(function () {
            if (!unmountedRef.current) setBusyKey("settings:save", false);
          });
      }

      React.useEffect(function () {
        unmountedRef.current = false;
        loadSettings();
        loadChannels();
        return function () {
          unmountedRef.current = true;
          var epochs = loginEpochRef.current || {};
          var keys = Object.keys(epochs);
          for (var index = 0; index < keys.length; index += 1) {
            epochs[keys[index]] = (epochs[keys[index]] || 0) + 1;
          }
        };
      }, []);

      var header = React.createElement(
        "div",
        { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", marginBottom: "14px" } },
        React.createElement(
          "div",
          null,
          React.createElement("h2", { style: H2_STYLE }, SETTINGS_LABEL),
          React.createElement("div", { style: MUTED_STYLE }, "Ria 运营开关、说话风格、定期反思与通道管理")
        ),
        React.createElement(
          "button",
          {
            type: "button",
            style: BUTTON_STYLE,
            onClick: function () {
              loadSettings();
              loadChannels();
            }
          },
          "刷新"
        )
      );

      var settingsBody;
      if (settingsView.phase === "loading" && !settingsView.value) {
        settingsBody = React.createElement("div", { style: MUTED_STYLE }, "正在加载设置…");
      } else if (settingsView.phase === "error" && !settingsView.value) {
        settingsBody = errorBox(settingsView.error, loadSettings);
      } else {
        var settings = settingsView.value || {};
        var styleSettings = settings.style || {};
        var reflectionSettings = settings.reflection || {};
        var auditSettings = reflectionSettings.audit || {};
        var channelsSettings = settings.channels || {};
        var basicFields = [
          checkRow(
            "自动放行低风险审批（observeAutoApprove）",
            checkboxInput("observeAutoApprove", settings.observeAutoApprove, function (value) { setTop("observeAutoApprove", value); }),
            "仅对 observe 会话的低风险审批生效"
          ),
          checkRow(
            "上下文协助（contextAssist）",
            checkboxInput("contextAssist", settings.contextAssist, function (value) { setTop("contextAssist", value); })
          ),
          checkRow(
            "允许高风险会话操作（allowHighRiskSessionOps）",
            checkboxInput("allowHighRiskSessionOps", settings.allowHighRiskSessionOps, function (value) { setTop("allowHighRiskSessionOps", value); }),
            "覆盖归档用户会话、调整权限等高风险操作"
          ),
          fieldRow(
            "审批策略",
            selectInput("approvalPolicy", settings.approvalPolicy, [["default", "默认"], ["strict", "严格"]], function (value) { setTop("approvalPolicy", value); })
          ),
          fieldRow(
            "日志保留天数",
            numberInput("logRetentionDays", settings.logRetentionDays, 1, function (value) { setTop("logRetentionDays", value); })
          ),
          checkRow(
            "暂停所有通道推送（channels.paused）",
            checkboxInput("channels.paused", channelsSettings.paused, function (value) { setChannels("paused", value); }),
            "全局开关；仍保留各通道独立暂停"
          ),
          fieldRow(
            "通道消息字符上限（channels.maxChars）",
            numberInput("channels.maxChars", channelsSettings.maxChars, 1, function (value) { setChannels("maxChars", value); })
          )
        ];
        var styleFields = [
          checkRow(
            "启用说话风格",
            checkboxInput("style.enabled", styleSettings.enabled, function (value) { setStyle("enabled", value); })
          ),
          fieldRow(
            "风格预设",
            selectInput("style.preset", styleSettings.preset, [["concise", "简洁"], ["warm", "温和"], ["formal", "正式"], ["playful", "活泼"]], function (value) { setStyle("preset", value); })
          ),
          fieldRow(
            "自定义风格",
            textAreaInput("style.custom", styleSettings.custom, 2, function (value) { setStyle("custom", value); })
          )
        ];
        var reflectionFields = [
          checkRow(
            "启用定期反思",
            checkboxInput("reflection.enabled", reflectionSettings.enabled, function (value) { setReflection("enabled", value); })
          ),
          fieldRow(
            "反思周期",
            selectInput("reflection.cadence", reflectionSettings.cadence, [["daily", "每天"], ["weekly", "每周"]], function (value) { setReflection("cadence", value); })
          ),
          fieldRow(
            "反思时间（HH:MM）",
            textInput("reflection.time", reflectionSettings.time, "09:00", function (value) { setReflection("time", value); })
          ),
          fieldRow(
            "每周执行日（1-7）",
            selectInput(
              "reflection.weekday",
              String(reflectionSettings.weekday === undefined ? 1 : reflectionSettings.weekday),
              [["1", "周一"], ["2", "周二"], ["3", "周三"], ["4", "周四"], ["5", "周五"], ["6", "周六"], ["7", "周日"]],
              function (value) { setReflection("weekday", Number(value)); }
            )
          )
        ];
        var auditFields = [
          fieldRow(
            "经验提炼",
            selectInput("reflection.audit.experiences", auditSettings.experiences, [["review", "人工审核"], ["auto", "自动生效"], ["off", "关闭"]], function (value) { setAudit("experiences", value); })
          ),
          fieldRow(
            "认知维护",
            selectInput("reflection.audit.cognitionMaintenance", auditSettings.cognitionMaintenance, [["suggest", "仅建议"], ["auto_non_user", "自动维护非用户记忆"], ["off", "关闭"]], function (value) { setAudit("cognitionMaintenance", value); })
          ),
          fieldRow(
            "通知策略",
            selectInput("reflection.audit.notifyChat", auditSettings.notifyChat, [["always", "总是通知"], ["on_findings", "仅在发现问题时"], ["never", "不通知"]], function (value) { setAudit("notifyChat", value); })
          ),
          checkRow(
            "核验系统健康",
            checkboxInput("reflection.audit.checkSystemHealth", auditSettings.checkSystemHealth, function (value) { setAudit("checkSystemHealth", value); })
          ),
          checkRow(
            "汇总开发者改进建议",
            checkboxInput("reflection.audit.includeDevSuggestions", auditSettings.includeDevSuggestions, function (value) { setAudit("includeDevSuggestions", value); })
          ),
          checkRow(
            "归档反思报告",
            checkboxInput("reflection.audit.archiveReport", auditSettings.archiveReport, function (value) { setAudit("archiveReport", value); })
          )
        ];
        settingsBody = React.createElement(
          "div",
          null,
          settingsView.error ? React.createElement("div", { style: ERROR_STYLE }, settingsView.error) : null,
          React.createElement("div", { style: { fontWeight: 600, marginBottom: "6px" } }, "运行开关"),
          formGrid(basicFields),
          React.createElement("div", { style: { fontWeight: 600, margin: "14px 0 6px" } }, "说话风格"),
          formGrid(styleFields),
          React.createElement("div", { style: { fontWeight: 600, margin: "14px 0 6px" } }, "定期反思"),
          formGrid(reflectionFields),
          React.createElement("div", { style: { fontWeight: 600, margin: "14px 0 6px" } }, "反思审计策略"),
          formGrid(auditFields),
          React.createElement(
            "div",
            { style: { marginTop: "14px" } },
            React.createElement(
              "button",
              { type: "button", "data-action": "save-settings", disabled: isBusyKey("settings:save"), style: BUTTON_STYLE, onClick: saveSettings },
              isBusyKey("settings:save") ? "保存中…" : "保存设置"
            ),
            React.createElement(
              "button",
              { type: "button", style: BUTTON_STYLE, onClick: function () { loadSettings(); loadChannels(); } },
              "重新加载"
            )
          )
        );
      }

      var channelBody;
      if (channelsView.loading && channelsView.items.length === 0) {
        channelBody = React.createElement("div", { style: MUTED_STYLE }, "正在加载通道…");
      } else if (channelsView.error) {
        channelBody = errorBox(channelsView.error, loadChannels);
      } else if (channelsView.items.length === 0) {
        channelBody = React.createElement("div", { style: MUTED_STYLE }, "暂无已配置通道");
      } else {
        channelBody = React.createElement(
          "div",
          null,
          channelsView.items.map(function (channel) {
            var channelId = channel.channelId;
            var login = loginViews[channelId];
            var paused = channel.paused === true;
            var isBusy = isChannelBusy(channelId);
            return React.createElement(
              "div",
              { key: channelId, style: { border: "1px solid " + BORDER_COLOR, borderRadius: "8px", padding: "12px", marginBottom: "10px" } },
              React.createElement(
                "div",
                { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
                React.createElement(
                  "div",
                  null,
                  React.createElement("strong", null, channelName(channelId)),
                  React.createElement("span", { style: Object.assign({}, MUTED_STYLE, { marginLeft: "8px" }) }, channelId)
                ),
                React.createElement(
                  "div",
                  { style: MUTED_STYLE },
                  labelOf(CHANNEL_PHASE_LABELS, channel.phase)
                    + " · " + (channel.connected ? "已连接" : "未连接")
                    + " · " + (channel.loggedIn ? "已登录" : "未登录")
                    + (paused ? " · 推送已暂停" : " · 推送中")
                )
              ),
              channel.accountId ? React.createElement("div", { style: MUTED_STYLE }, "账号：" + channel.accountId) : null,
              channel.lastError ? React.createElement("div", { style: ERROR_STYLE }, "最近错误：" + channel.lastError) : null,
              React.createElement(
                "div",
                { style: { marginTop: "8px" } },
                React.createElement(
                  "button",
                  {
                    type: "button",
                    "data-channel": channelId,
                    "data-action": paused ? "resume" : "pause",
                    disabled: isBusy,
                    style: BUTTON_STYLE,
                    onClick: function () { toggleChannelPause(channel); }
                  },
                  paused ? "恢复推送" : "暂停推送"
                ),
                React.createElement(
                  "button",
                  {
                    type: "button",
                    "data-channel": channelId,
                    "data-action": "login",
                    disabled: isBusy,
                    style: BUTTON_STYLE,
                    onClick: function () { startChannelLogin(channelId); }
                  },
                  "扫码登录"
                ),
                React.createElement(
                  "button",
                  {
                    type: "button",
                    "data-channel": channelId,
                    "data-action": "reconnect",
                    disabled: isBusy,
                    style: BUTTON_STYLE,
                    onClick: function () { channelAction(channelId, "reconnect", undefined, "已发起重连"); }
                  },
                  "重新连接"
                ),
                React.createElement(
                  "button",
                  {
                    type: "button",
                    "data-channel": channelId,
                    "data-action": "logout",
                    disabled: isBusy,
                    style: BUTTON_STYLE,
                    onClick: function () { channelAction(channelId, "logout", undefined, "已退出登录"); }
                  },
                  "退出登录"
                )
              ),
              login
                ? React.createElement(
                    "div",
                    { style: { marginTop: "10px", paddingTop: "10px", borderTop: "1px solid " + BORDER_COLOR } },
                    React.createElement("div", { style: { fontWeight: 600 } }, "扫码登录 · " + labelOf(LOGIN_PHASE_LABELS, login.phase)),
                    login.message ? React.createElement("div", { style: MUTED_STYLE }, login.message) : null,
                    login.error ? React.createElement("div", { style: ERROR_STYLE }, login.error) : null,
                    login.qrDataUrl
                      ? React.createElement("img", {
                          src: login.qrDataUrl,
                          alt: "登录二维码",
                          style: { width: "180px", height: "180px", display: "block", marginTop: "8px", background: "#fff", padding: "6px", borderRadius: "6px" }
                        })
                      : null,
                    React.createElement(
                      "button",
                      {
                        type: "button",
                        "data-channel": channelId,
                        "data-action": "poll-login",
                        disabled: isChannelBusy(channelId) || isBusyKey(channelId + ":poll"),
                        style: BUTTON_STYLE,
                        onClick: function () { pollChannelLogin(channelId); }
                      },
                      "刷新登录状态"
                    )
                  )
                : null
            );
          })
        );
      }

      return React.createElement(
        "div",
        { "data-ria-settings-page": "1", style: PAGE_STYLE },
        header,
        notice ? React.createElement("div", { style: SUCCESS_STYLE }, notice) : null,
        actionError ? React.createElement("div", { style: ERROR_STYLE }, actionError) : null,
        panelSection("基础设置", settingsBody),
        panelSection("通道管理", channelBody)
      );
    }

    function apply(ctx) {
      ctx.slots.inject("main", function () {
        return ctx.slots.register(
          { name: "main", key: PANEL_ID },
          function () { return React.createElement(DashboardPage); }
        );
      });
      ctx.slots.inject("sidebar.panellist", function () {
        return ctx.slots.register(
          {
            name: "sidebar.panellist",
            id: PANEL_ID,
            order: 100,
            label: function () { return ENTRY_LABEL; }
          },
          function (props) {
            return React.createElement(RiaPanelEntry, { ctx: ctx, size: props && props.size });
          }
        );
      });
      ctx.slots.inject("settings.section", function () {
        return ctx.slots.register(
          {
            name: "settings.section",
            id: SETTINGS_SECTION_ID,
            order: 25,
            label: function () { return SETTINGS_SECTION_LABEL; }
          },
          function () { return React.createElement(SettingsPage); }
        );
      });
    }

    exports.apply = apply;
    exports.inject = ["slots", "sessions", "uiWorkspace"];
    return module.exports;
  }
});
