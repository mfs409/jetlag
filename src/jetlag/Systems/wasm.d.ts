/**
 * Declare the URL of the physics engine's WebAssembly file.  It will be
 * provided via the build process (`cli/main.mjs`)
 */
declare module "jetlag2d-physics-wasm" {
  const url: string;
  export default url;
}
