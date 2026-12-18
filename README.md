# unity-web-template

The Portal WebGL template for Unity: copy `dist/PortalSDK` into a project's `Assets/WebGLTemplates/` and pick it in
Player Settings. It loads the Portal SDK from `https://sdk.portalapp.games/sdk.umd.js` and starts the Unity loader
after `PortalSDK.initialize()`; the engine files start downloading at page start (Chromium: all four, WebKit: the
loader and the framework), so they arrive while `initialize()` runs. A game gets a template change only when it is
rebuilt with it.

`test/preload` proves each boot file downloads once and starts before the SDK script has finished:
`cd test/preload && npm install && npx playwright install chromium webkit && npm test`
(`node run.mjs --loader <a build's Build/*.loader.js>` runs a real Unity loader instead of the stub).
