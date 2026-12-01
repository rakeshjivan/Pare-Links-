/* Browser version of Pare Link Checker: stands in for the desktop app's window.api.
   A web page can't open other sites itself, so each link address is sent to the relay (relay/worker.js),
   which opens it and reports back. The file being checked is never sent anywhere. */
(function () {
  "use strict";
  var RELAY = window.PARE_RELAY;
  window.api = {
    check: function (address) {
      return fetch(RELAY + "/check?url=" + encodeURIComponent(address), { cache: "no-store" }).then(function (r) {
        if (!r.ok) throw new Error("The relay refused the request (" + r.status + ")");
        return r.json();
      });
    },
    saveFile: function (file) {
      var type = /\.csv$/i.test(file.name) ? "text/csv" : "text/html";
      var url = URL.createObjectURL(new Blob([file.text], { type: type + ";charset=utf-8" }));
      var a = document.createElement("a");
      a.href = url; a.download = file.name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
      return Promise.resolve("your Downloads folder");
    },
    openExternal: function (address) { window.open(address, "_blank", "noopener"); return Promise.resolve(); },
    version: function () { return Promise.resolve(""); },
    restartToUpdate: function () {},
    onUpdateReady: function () {}
  };
})();
