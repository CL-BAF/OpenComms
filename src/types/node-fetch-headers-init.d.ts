// Compatibility declaration for the locked @opencode-ai/plugin.
//
// The plugin's declaration (node_modules/@opencode-ai/plugin/dist/index.d.ts:26)
// references the bare global type `HeadersInit`, which @types/node does not
// declare. Without this, `tsc --noEmit --skipLibCheck false` fails with
// TS2304 "Cannot find name 'HeadersInit'" in every TypeScript configuration.
//
// Node-only scope: the type is derived from the existing Node fetch surface
// (`RequestInit.headers`, which extends undici.RequestInit) rather than copied
// by hand or imported from a transitive dependency. It is intended only for the
// Node-only configurations (tsconfig.json / tsconfig.build.json /
// tsconfig.test.json). It is not published: package.json ships only dist/ and
// `declaration` is false.
//
// Retirement: delete this file once the plugin or the Node type definitions
// supply a proper resolution (the plugin stops using the bare global
// `HeadersInit`, or @types/node declares it), or once a DOM/browser
// configuration is added that would include this file and conflict with
// lib.dom's `HeadersInit`. A skipped library check (`skipLibCheck: true`) is not
// a reason to remove it.

declare global {
  type HeadersInit = NonNullable<RequestInit["headers"]>
}
export {}
