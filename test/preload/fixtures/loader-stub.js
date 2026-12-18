// Stands in for Build/*.loader.js with the same requests as the Unity 2022.3 loader
// (createUnityInstance -> loadBuild): the framework as a <script src> appended to <body>, and
// the data through downloadBinary("dataUrl") -> cachedFetch / fetchWithProgress, which calls
// fetch(url, { method: "GET", companyName, productName, productVersion, control, mode, onProgress })
// with mode undefined for http(s) URLs. On a first visit (nothing in the UnityCache IndexedDB)
// there are no extra headers. run.mjs --loader <real loader.js> runs the real thing instead.
function createUnityInstance(canvas, config, onProgress) {
  var Module = {
    locateFile: function (url) { return url == "build.wasm" ? this.codeUrl : url; },
  };
  for (var key in config) Module[key] = config[key];

  function downloadBinary(urlId) {
    var url = Module[urlId];
    var mode = /file:\/\//.exec(url) ? "same-origin" : undefined;
    return fetch(url, {
      method: "GET",
      companyName: Module.companyName,
      productName: Module.productName,
      productVersion: Module.productVersion,
      control: url == Module.dataUrl ? "must-revalidate" : "no-store",
      mode: mode,
      onProgress: function () {},
    }).then(function (response) { return response.arrayBuffer(); });
  }

  return new Promise(function (resolve) {
    var script = document.createElement("script");
    script.src = Module.frameworkUrl;
    script.onload = function () {
      var fw = unityFramework;
      unityFramework = null;
      fw(Module);
    };
    document.body.appendChild(script);
    downloadBinary("dataUrl").then(function () { resolve({}); });
  });
}
