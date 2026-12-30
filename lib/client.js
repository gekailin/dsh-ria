/**
 * dsh-ria client half: one sidebar entry that opens the single global Ria
 * session as an ordinary session view.
 *
 * Mirrors the previous Ria entry shape: a `sidebar.panellist` icon named
 * "阿汐・Ria" selects a keyed `main` panel, whose Launcher validates or
 * creates the Ria Chat session and navigates to it. The browser artifact is
 * copied to dist/client.js by scripts/build.mjs.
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

    function api(path, method) {
      var init = {
        method: method || "GET",
        credentials: "same-origin"
      };
      if (init.method !== "GET") {
        init.headers = { "x-dsh-ria": "1" };
      }
      return fetch(API + path, init).then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (body) {
          if (!response.ok) throw new Error(body.error || "HTTP " + response.status);
          return body;
        });
      });
    }

    async function openKnown(ctx, sessionId) {
      var sessions = ctx.sessions;
      if (sessions && typeof sessions.refresh === "function") {
        var phase;
        var byId;
        try {
          var snap = sessions.list && sessions.list.getSnapshot ? sessions.list.getSnapshot() : undefined;
          phase = snap && snap.phase;
          byId = snap && snap.byId;
        } catch (_error) {
          phase = undefined;
          byId = undefined;
        }
        if (phase !== "ready" || !byId || !byId[sessionId]) {
          await sessions.refresh();
        }
      }
      await ctx.uiWorkspace.openSession(sessionId);
    }

    function Launcher(props) {
      var ctx = props.ctx;
      var state = React.useState({ phase: "opening", message: "" });
      var view = state[0];
      var setView = state[1];
      var attempt = React.useState(0);
      var tick = attempt[0];
      var retry = attempt[1];

      React.useEffect(function () {
        var cancelled = false;
        setView({ phase: "opening", message: "" });
        api("/chat/ensure", "POST")
          .then(function (body) {
            if (!body || !body.chatSessionId) throw new Error("The host did not return a Ria session id");
            return body.chatSessionId;
          })
          .then(function (sessionId) {
            return openKnown(ctx, sessionId);
          })
          .then(function () {
            if (!cancelled) setView({ phase: "opened", message: "" });
          })
          .catch(function (error) {
            if (!cancelled) setView({ phase: "error", message: String(error && error.message ? error.message : error) });
          });
        return function () { cancelled = true; };
      }, [ctx, tick]);

      var style = {
        padding: "32px",
        color: "var(--dsw-alias-label-secondary, #666)",
        fontSize: "13px",
        lineHeight: "1.6"
      };
      if (view.phase === "error") {
        return React.createElement(
          "div",
          { style: style },
          React.createElement("div", null, "无法打开" + ENTRY_LABEL),
          React.createElement("div", { style: { marginTop: "8px", color: "var(--dsw-alias-state-error-primary, #c33)" } }, view.message),
          React.createElement(
            "button",
            {
              type: "button",
              onClick: function () { retry(function (value) { return value + 1; }); },
              style: { marginTop: "16px", padding: "6px 12px", cursor: "pointer" }
            },
            "重试"
          )
        );
      }
      return React.createElement("div", { style: style }, "正在打开" + ENTRY_LABEL + "…");
    }

    function RiaPanelEntry(props) {
      return React.createElement(
        "span",
        { style: { display: "inline-flex", alignItems: "center" } },
        React.createElement(RiaIcon, { size: props && props.size })
      );
    }

    function apply(ctx) {
      ctx.slots.inject("main", function () {
        return ctx.slots.register(
          { name: "main", key: PANEL_ID },
          function () { return React.createElement(Launcher, { ctx: ctx }); }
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
    }

    exports.apply = apply;
    exports.inject = ["slots", "sessions", "uiWorkspace"];
    return module.exports;
  }
});
