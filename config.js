/*
 * Paths and the Bare transport for the static Pages build.
 * Pages cannot run the Bare server, so proxying goes through the dedicated Worker.
 */
(function () {
  var path = self.location.pathname || "/";
  var base = path.slice(0, path.lastIndexOf("/") + 1);

  self.__PRIVATE_KAHOOT_BASE__ = base;
  self.__PRIVATE_KAHOOT_BARE__ =
    "https://private-kahoot-bare.damonrosshutchins.workers.dev/";
})();
