// Stands in for Build/*.framework.js. The real one is Emscripten output; the only request it makes
// at boot is the wasm, exactly like this (Unity 2022.3 framework, instantiateAsync):
//   fetch(wasmBinaryFile, { credentials: 'same-origin' }) -> WebAssembly.instantiateStreaming
// where wasmBinaryFile = Module.locateFile("build.wasm") = config.codeUrl.
var unityFramework = function (Module) {
  var wasmBinaryFile = Module.locateFile("build.wasm", "");
  fetch(wasmBinaryFile, { credentials: "same-origin" })
    .then(function (response) { return WebAssembly.instantiateStreaming(response, {}); })
    .then(function () { window.__wasmInstantiated = true; });
};
