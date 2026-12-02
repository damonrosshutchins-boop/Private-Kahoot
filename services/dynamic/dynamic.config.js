// See documentation for more information
(function () {
  function inferBase() {
    if (self.__PRIVATE_KAHOOT_BASE__) return self.__PRIVATE_KAHOOT_BASE__;

    var pathname = (self.location && self.location.pathname) || "";
    var markers = ["/classes/english/", "/work/"];
    for (var index = 0; index < markers.length; index++) {
      var at = pathname.indexOf(markers[index]);
      if (at !== -1) return pathname.slice(0, at + 1);
    }

    var script = self.document && self.document.currentScript;
    if (script && script.src) {
      try {
        var scriptPath = new URL(script.src).pathname;
        var workAt = scriptPath.indexOf("/work/");
        if (workAt !== -1) return scriptPath.slice(0, workAt + 1);
      } catch (_) {
        // Fall through to the root-relative default.
      }
    }
    return "/";
  }

  var base = inferBase();
  var localHost = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(
    (self.location && self.location.hostname) || ""
  );
  var bare =
    self.__PRIVATE_KAHOOT_BARE__ ||
    (localHost
      ? base + "bare/"
      : "https://private-kahoot-bare.damonrosshutchins.workers.dev/");

  self.__PRIVATE_KAHOOT_BASE__ = base;
  self.__PRIVATE_KAHOOT_BARE__ = bare;

  self.__dynamic$config = {
    prefix: base + "classes/english/",
    encoding: "xor",
    mode: "production",
    logLevel: 0,
    bare: {
      version: 3,
      path: bare,
    },
    tab: {
      title: null,
      icon: null,
      ua: null,
    },
    assets: {
      prefix: base + "work/",
      files: {
        handler: "dynamic.handler.js",
        client: "dynamic.client.js",
        worker: "dynamic.worker.js",
        config: "dynamic.config.js",
        inject: null,
      },
    },
    block: [],
  };
})();
