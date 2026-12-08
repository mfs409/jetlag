#!/usr/bin/env node
// The `jetlag2d` command: everything a JetLag workspace needs to make, serve, and
// build games, and to make a multiplayer server.
//
// The command works from a workspace's package.json (`"serve": "jetlag2d
// serve"`). It also works via `npx jetlag2d`.
//
// The script takes any of the following commands:
//
//   {init, create, fetch, serve, build, zip, clean, create-server, help}
//
// For more information, see the help function.
//
// A workspace can have MANY game projects side by side under `src/`.  A project
// is a folder `src/<name>/` that has a `<name>.ts` and a `<name>.html`.

import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import * as esbuild from 'esbuild';
import chalk from 'chalk';
import AdmZip from 'adm-zip';
import * as readline from 'readline/promises';

/** Print usage information */
function help() {
  console.log(`npm run <command> [name]: Runs a command from package.json

  Commands for Working on a Project
    create [name]  Create a new project: makes a src/<name>/ folder from a
                   template.  Prompts for [name] if none given.
    serve [name]   Serve a project in development mode, rebuilding and
                   live-reloading the browser whenever the code changes.
    fetch tutorial <game> [name]
    fetch <url> [name]
                   Copy a game into src/<name>/, from the JetLag book
                   (\`fetch tutorial 02/showcase\`) or from the address of a
                   .jetlag file.
                   Options:
                     --force (replace an existing project, after saving it in 
                             .jetlag-backups/)
                     --dry-run
                     --yes (don't ask first)
                     --base <url> (a different address for the book)
    check          Run TypeScript's type checker (no output files) on all of
                   the code

  Commands for Shipping
    build [name]   Build a project as a standalone, ready-to-deploy package
                   (dist/<name>/)
    zip [name]     Build a project (as \`build\` does), and then put the
                   package in a single file, dist/<name>.zip

  Commands for Cleaning Up
    clean          Remove any built files that aren't tracked by git

  Other Commands
    help           Print this message

  [name] is the name of a folder in src/.  If you leave it out, serve, build,
  and zip ask you to pick one.  Giving a command a name looks like this: 
  \`npm run serve my_game\`.

  To make a new workspace, run \`npx jetlag2d init <folder>\`.  To make a
  multiplayer server, run \`npx jetlag2d create-server <folder>\`.
`);
}

/** The root of the engine: the parent of the folder that holds main.mjs */
const engineRoot = fs.realpathSync(path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));

/**
 * The root of the workspace being worked on: the nearest folder, starting from
 * where the command was run and going up, that has a package.json.  (`npm run`
 * starts in that folder already.)
 */
function findWorkspaceRoot() {
  const start = fs.realpathSync(process.cwd());
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    if (path.dirname(dir) === dir) return start;
  }
}
const root = findWorkspaceRoot();

/** The folder that holds every project's own sub-folder */
const srcFolder = path.join(root, "src");

/**
 * Projects import the engine as "jetlag2d".  In a workspace, that's the
 * installed package, so there's nothing to do.  In the engine's own repo, there
 * is no installed package, so esbuild finds it via this alias instead.
 *
 * NB: This mapping is also in tsconfig.json's `paths`, for the type checking.
 */
const ENGINE_ALIAS = root === engineRoot ? { jetlag2d: path.join(srcFolder, "jetlag.ts") } : {};

/**
 * The physics engine is a WebAssembly file.  Games reach it through this name,
 * and esbuild's file loader copies it next to the game and gives the game its
 * URL.  (The package's "exports" don't allow importing the file by its path,
 * so the alias goes straight to the file.)
 */
const PHYSICS_ALIAS = {
  "jetlag2d-physics-wasm": path.join(path.dirname(fileURLToPath(import.meta.resolve("box2d3-wasm/compat"))), "compat", "Box2D.compat.wasm"),
};

/** The checked-in template a new project is created from */
const templateFolder = path.join(engineRoot, "templates", "game");

/** Where `npm run build` puts each project's deployable package */
const DEPLOY_OUTPUT_FOLDER = path.join(root, "dist");

/** Written at the top of every served bundle for hot reload */
const LIVE_RELOAD_BANNER = `new EventSource("/esbuild").addEventListener("change", () => location.reload());`;

/** Clean up by deleting the output folder */
function clean() {
  fs.rmSync(DEPLOY_OUTPUT_FOLDER, { recursive: true, force: true });
  console.log(chalk.green(`  ✓ Removed build output folders`));
}

/**
 * Find every project: a folder in `src/` with a `<name>.ts` and a `<name>.html`
 * in it
 *
 * @returns The names of the projects, in alphabetical order
 */
function findProjects() {
  const names = [];
  for (const entry of fs.readdirSync(srcFolder, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const ts = path.join(srcFolder, entry.name, `${entry.name}.ts`);
    const html = path.join(srcFolder, entry.name, `${entry.name}.html`);
    if (fs.existsSync(ts) && fs.existsSync(html)) names.push(entry.name);
  }
  return names.sort();
}

/**
 * Compute the names of the code files to bundle for a project.
 *
 * In addition to the obvious `<name>.ts`, a project might have other
 * `*.bundle.ts` files in its folder, such as for web workers.
 *
 * @param project The name of the project
 */
function entryPointsFor(project) {
  const folder = path.join(srcFolder, project);
  const extra = fs.readdirSync(folder).filter((f) => f.endsWith(".bundle.ts")).map((f) => path.join(folder, f));
  return [path.join(folder, `${project}.ts`), ...extra];
}

/**
 * Pick the project that a command should work on.  If the command was given a
 * name, use it.  If not, use the only project, or (in a terminal) ask which one,
 * suggesting the one whose code was edited most recently.  Otherwise say what
 * to do and which projects exist, and exit.
 *
 * @param command The command that needs a project, such as "serve"
 * @param name    The name given on the command line, if any
 *
 * @returns The name of the project
 */
async function chooseProject(command, name) {
  const projects = findProjects();
  if (projects.length === 0) {
    console.error(`No projects yet.  Run ${chalk.green("npm run create")} to make one.`);
    process.exit(1);
  }
  if (name) {
    if (projects.includes(name)) return name;
    console.error(chalk.red(`No project named '${name}'.`));
  } else if (projects.length === 1) {
    return projects[0];
  } else if (process.stdin.isTTY) {
    return await askForProject(projects);
  } else {
    console.error(chalk.red(`'${command}' needs the name of a project.`));
  }
  console.error(`Usage: ${chalk.green(`npm run ${command} <name>`)}`);
  console.error(`Projects that exist: ${projects.join(", ")}`);
  process.exit(1);
}

/**
 * List the projects, most recently edited first, and let the user choose one by
 * number or name.  Pressing enter chooses the first.
 *
 * @param projects The names of all of the projects
 *
 * @returns The name of the chosen project
 */
async function askForProject(projects) {
  const edited = (p) => fs.statSync(path.join(srcFolder, p, `${p}.ts`)).mtimeMs;
  const ordered = [...projects].sort((a, b) => edited(b) - edited(a));
  ordered.forEach((p, i) => console.log(`  ${i + 1}. ${p}${i === 0 ? chalk.gray("  (edited most recently)") : ""}`));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`Which project? [1] `)).trim();
  rl.close();
  const choice = answer === "" ? ordered[0] : ordered[Number(answer) - 1] ?? ordered.find((p) => p === answer);
  if (!choice) {
    console.error(chalk.red(`'${answer}' isn't one of the projects.`));
    process.exit(1);
  }
  return choice;
}

/**
 * Create a new project: make `src/<name>/` and copy the template into it
 * (renamed to match `<name>`).
 *
 * @param name The new project's folder name, or undefined to prompt for one
 */
async function create(name) {
  if (!name) {
    if (!process.stdin.isTTY) {
      console.error(chalk.red(`Run this with a name (e.g. \`npm run create my_game\`) when not in an interactive terminal.`));
      process.exit(1);
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    name = (await rl.question("Name for the new project (letters, numbers, _, - only): ")).trim();
    rl.close();
  }

  if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    console.error(chalk.red(`'${name}' isn't a valid project name.  Use only letters, numbers, '_', and '-'.`));
    process.exit(1);
  }
  const destFolder = path.join(srcFolder, name);
  if (fs.existsSync(destFolder)) {
    console.error(chalk.red(`src/${name}/ already exists.`));
    process.exit(1);
  }
  fs.mkdirSync(destFolder, { recursive: true });

  // The template's own script tag points at "./game.js", because it doesn't
  // know its own eventual name.  Point it at this project's real output name.
  const templateHtml = fs.readFileSync(path.join(templateFolder, "game.html"), "utf8");
  fs.writeFileSync(path.join(destFolder, `${name}.html`), templateHtml.replace('src="./game.js"', `src="./${name}.js"`));
  fs.copyFileSync(path.join(templateFolder, "game.ts"), path.join(destFolder, `${name}.ts`));
  // Every project keeps its images, sounds, and fonts in its own `assets`
  // folder.  The .gitkeep makes git track the folder while it's empty; `build`
  // doesn't copy it.
  fs.mkdirSync(path.join(destFolder, "assets"));
  fs.writeFileSync(path.join(destFolder, "assets", ".gitkeep"), "");

  console.log(chalk.green(`  ✓ Created src/${name}/${name}.ts, src/${name}/${name}.html, and src/${name}/assets/`));
  console.log(`\nNext steps:`);
  console.log(`  - Edit src/${name}/${name}.ts`);
  console.log(`  - Run ${chalk.green(`npm run serve ${name}`)} to see it`);
}

/**
 * Build and serve a project in development mode, rebuilding and reloading the
 * browser whenever its code changes.
 *
 * esbuild does all of the work.  It serves everything in `src/` as it is, so
 * the project's HTML and assets are served from where they are.  The only thing
 * that isn't a file on disk is the compiled code, which esbuild makes on the
 * fly, in memory (`write: false`), at the path where the HTML expects it.
 *
 * @param name The project to serve
 */
async function serve(name) {
  const project = await chooseProject("serve", name);
  const ctx = await esbuild.context({
    entryPoints: entryPointsFor(project),
    alias: { ...ENGINE_ALIAS, ...PHYSICS_ALIAS },
    outdir: srcFolder,
    outbase: srcFolder,
    write: false,
    bundle: true,
    sourcemap: true,
    platform: "browser",
    // a project may import a .wasm file; it gets a URL
    loader: { ".wasm": "file" },
    // some libraries mention Node's built-in modules in code that only runs under Node
    external: ["node:*"],
    banner: { js: LIVE_RELOAD_BANNER },
  });
  await ctx.watch();
  const port = 7000;
  await ctx.serve({ port, host: "localhost", servedir: srcFolder });
  console.log(chalk.green(`\nServing at http://localhost:${port}/${project}/${project}.html`));
  console.log(`  - The browser will auto-reload when code, assets, or an HTML file change`);
  console.log(`  - Press ${chalk.red("ctrl-c")} to stop the server`);
}

/**
 * Build a project as a standalone, ready-to-deploy package: a single
 * self-contained, minified bundle, so `dist/<name>/` can be zipped up and
 * hosted anywhere on its own.
 *
 * Assets come from the project's own `assets/` folder, if it has one.  Files
 * whose names start with "." (such as `.gitkeep`) are not copied.
 *
 * @param name The project to build
 */
async function build(name) {
  const project = await chooseProject("build", name);
  console.log(`\nBuilding '${project}' for deployment\n`);
  const deployFolder = path.join(DEPLOY_OUTPUT_FOLDER, project);
  fs.rmSync(deployFolder, { recursive: true, force: true });
  fs.mkdirSync(deployFolder, { recursive: true });

  fs.copyFileSync(path.join(srcFolder, project, `${project}.html`), path.join(deployFolder, "index.html"));
  console.log(`  ✓ Copied '${project}.html' to '${deployFolder}' as 'index.html'`);

  const assets = path.join(srcFolder, project, "assets");
  if (fs.existsSync(assets)) {
    fs.cpSync(assets, path.join(deployFolder, "assets"), {
      recursive: true,
      filter: (src) => !path.basename(src).startsWith("."),
    });
    console.log(`  ✓ Copied assets from '${assets}'`);
  }

  await esbuild.build({
    entryPoints: entryPointsFor(project),
    alias: { ...ENGINE_ALIAS, ...PHYSICS_ALIAS },
    outdir: deployFolder,
    outbase: path.join(srcFolder, project),
    bundle: true,
    minify: true,
    sourcemap: false,
    platform: "browser",
    // a project may import a .wasm file; it is copied next to the bundle
    loader: { ".wasm": "file" },
    assetNames: "[name]",
    external: ["node:*"],
  });
  console.log(chalk.green(`  ✓ Compiled TypeScript to JavaScript\n`));
  console.log(chalk.green(`Build complete: '${deployFolder}'\n`));
}

/**
 * Build a project as a standalone package, and then put that package into a
 * single .zip file, next to the package's folder.
 *
 * @param name The project to build and zip
 */
async function zip(name) {
  const project = await chooseProject("zip", name);
  await build(project);
  const zipFile = path.join(DEPLOY_OUTPUT_FOLDER, `${project}.zip`);
  // Everything in the package goes at the top of the zip, which is what itch.io and its kind need
  const archive = new AdmZip();
  archive.addLocalFolder(path.join(DEPLOY_OUTPUT_FOLDER, project));
  archive.writeZip(zipFile);
  console.log(chalk.green(`  ✓ Zipped it into '${zipFile}'\n`));
}

/** The engine's own version, which a new workspace pins */
const engineVersion = JSON.parse(fs.readFileSync(path.join(engineRoot, "package.json"), "utf8")).version;

/**
 * What a new workspace's package.json asks to install as "jetlag2d": exactly
 * the version that made the workspace, so that games don't change underneath
 * their authors.
 */
function jetlagDependency() {
  return engineVersion;
}

/**
 * Make a new project folder from one of the folders in `templates/`.  It goes
 * wherever the user says, relative to where they ran the command, and is given
 * its own package name (the template's is generic).
 *
 * @param template The name of the folder in `templates/` to copy
 * @param dir      The folder to make, which must not already have things in it
 *
 * @returns The full path of the new folder
 */
function scaffold(template, dir) {
  const dest = path.resolve(dir);
  if (fs.existsSync(dest) && fs.readdirSync(dest).length > 0) {
    console.error(chalk.red(`'${dir}' already exists and isn't empty.`));
    process.exit(1);
  }
  fs.cpSync(path.join(engineRoot, "templates", template), dest, {
    recursive: true,
    filter: (src) => !["node_modules", "dist"].includes(path.basename(src)),
  });

  // npm won't publish a file named .gitignore, so templates keep it as
  // _gitignore
  const gitignore = path.join(dest, "_gitignore");
  if (fs.existsSync(gitignore)) fs.renameSync(gitignore, path.join(dest, ".gitignore"));

  const packageFile = path.join(dest, "package.json");
  const pkg = JSON.parse(fs.readFileSync(packageFile, "utf8"));
  pkg.name = path.basename(dest).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[._-]+/, "") || pkg.name;
  if (pkg.dependencies?.jetlag2d) pkg.dependencies.jetlag2d = jetlagDependency();
  fs.writeFileSync(packageFile, JSON.stringify(pkg, null, 2) + "\n");
  return dest;
}

/**
 * Make a new workspace for making games: a folder with a package.json that
 * installs JetLag, a tsconfig.json, and the other files that every set of
 * projects needs.  Games are added to it with `create`.
 *
 * @param dir The folder to make, or undefined to prompt for one
 */
async function init(dir) {
  if (!dir) {
    if (!process.stdin.isTTY) {
      console.error(chalk.red(`'init' needs the name of a folder to make.`));
      console.error(`Usage: ${chalk.green("npx jetlag2d init <folder>")}`);
      process.exit(1);
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    dir = (await rl.question("Name for the new folder [my-games]: ")).trim() || "my-games";
    rl.close();
  }
  scaffold("workspace", dir);
  console.log(chalk.green(`  ✓ Created the workspace in '${dir}'`));
  console.log(`\nNext steps:`);
  console.log(`  - Run ${chalk.green(`${dir === "." ? "" : `cd ${dir} && `}npm install`)}`);
  console.log(`  - Run ${chalk.green("npm run create my_game")} to make your first game, and read README.md`);
}

/**
 * Make a new multiplayer server project from the template: a folder with
 * everything the server needs, which is meant to be edited.
 *
 * @param dir The folder to make
 */
function createServer(dir) {
  if (!dir) {
    console.error(chalk.red(`'create-server' needs the name of a folder to make.`));
    console.error(`Usage: ${chalk.green("npx jetlag2d create-server <folder>")}`);
    process.exit(1);
  }
  scaffold("server", dir);
  console.log(chalk.green(`  ✓ Created the server in '${dir}'`));
  console.log(`\nNext steps:`);
  console.log(`  - Run ${chalk.green(`cd ${dir} && npm install && npm start`)}`);
  console.log(`  - Read ${path.join(dir, "README.md")}, especially before putting it on the internet`);
}

/** Where the book is published.  `--base` overrides it */
const BOOK_URL = "https://mfs409.github.io/jetlag-tutorials";

/** The only manifest format that `fetch` understands */
const MANIFEST_FORMAT = 1;

/** Print an error and stop */
function fail(message) {
  console.error(chalk.red(`\n  ✗ ${message}\n`));
  process.exit(1);
}

/**
 * Check that a path from a manifest is a plain relative path, so a manifest can
 * only ever write inside the new project
 *
 * @param p The path
 *
 * @returns The path
 */
function safeRelative(p) {
  if (typeof p !== "string" || p === "" || p.startsWith("/") || p.includes("\\") || p.includes(":") || p.split("/").some((s) => s === ".." || s === "." || s === "")) {
    fail(`The manifest has a path that isn't safe to write: ${JSON.stringify(p)}`);
  }
  return p;
}

/**
 * Fetch a URL
 *
 * @param url    The address
 * @param origin The only site that may answer (a redirect elsewhere is refused)
 *
 * @returns The response, or `undefined` if the server says 404
 */
async function fetchOrMissing(url, origin) {
  let res;
  try {
    res = await fetch(url);
  } catch (e) {
    return fail(`Couldn't reach ${url}\n    (${e.cause?.code ?? e.message}).  Are you online?`);
  }
  // A redirect to another site is the same as asking another site
  if (new URL(res.url).origin !== origin) return fail(`${url} sent us to ${res.url}, which is a different site.  Not fetching from it.`);
  if (res.status === 404) return undefined;
  if (!res.ok) return fail(`${url} answered ${res.status} ${res.statusText}`);
  return res;
}

/**
 * Compare "major.minor.patch" strings
 *
 * @returns Negative if a < b, 0 if they're equal, positive if a > b
 */
function compareVersions(a, b) {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/**
 * Work out where the manifest is
 *
 * @param source   "tutorial" or a URL
 * @param location For "tutorial", where the game is in the book ("02/showcase",
 *                 or "02/showcase/showcase.jetlag"); otherwise nothing
 * @param base     The address of the book
 *
 * @returns The manifest's candidate URLs, in the order to try them
 */
function manifestUrls(source, location, base) {
  if (source !== "tutorial") {
    let url;
    try { url = new URL(source); } catch { return fail(`'${source}' isn't a URL.  Use \`tutorial <game>\` for a game from the book, e.g. \`npm run fetch tutorial 02/showcase\`.`); }
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return fail("Only https:// addresses can be fetched.");
    if (!url.pathname.endsWith(".jetlag")) return fail("That address should end in .jetlag");
    return [url.href];
  }
  if (!location) return fail("Say which game to fetch, e.g. `npm run fetch tutorial 02/showcase`.");
  location = location.replace(/^\/+|\/+$/g, "");
  if (location.endsWith(".jetlag")) return [`${base}/${safeRelative(location)}`];
  safeRelative(location);
  // "02/showcase" can mean 02/showcase.jetlag (a single file) or 02/showcase/showcase.jetlag
  return [`${base}/${location}.jetlag`, `${base}/${location}/${path.posix.basename(location)}.jetlag`];
}

/**
 * Find a manifest and check that it is one this version of `fetch` can use.
 * A manifest is a `.jetlag` file, which is JSON:
 *
 *     { "format": 1,
 *       "entry": "showcase.ts",
 *       "minEngineVersion": "3.0.0",
 *       "files": ["helpers.ts", "common.ts", "showcase.ts", "assets/font.ttf"] }
 *
 * Every path in it is relative to the manifest, and is also where the file goes
 * inside the new project.  A manifest with `"kind": "server"` has no `entry`.
 *
 * @param candidates  The addresses it might be at, in the order to try them
 *
 * @returns The manifest, where it was found, and the one site that may answer
 */
async function readManifest(candidates) {
  const origin = new URL(candidates[0]).origin;
  for (const c of candidates) {
    const res = await fetchOrMissing(c, origin);
    if (!res) continue;
    let manifest;
    try { manifest = await res.json(); } catch { return fail(`${c} isn't a manifest (it isn't JSON).`); }
    if (manifest.format !== MANIFEST_FORMAT) return fail(`This game needs a newer \`fetch\` (its manifest is format ${manifest.format}, and this one understands format ${MANIFEST_FORMAT}).  Update jetlag2d, and try again.`);
    // A manifest with no `kind` is a game
    const kind = manifest.kind ?? "game";
    if (kind !== "game" && kind !== "server") return fail(`This manifest is for something called '${kind}', which this \`fetch\` doesn't know how to fetch.  Update jetlag2d, and try again.`);
    if (!Array.isArray(manifest.files)) return fail("The manifest isn't well formed.");
    const files = manifest.files.map(safeRelative);
    if (new Set(files).size !== files.length) return fail("The manifest lists a file twice.");
    return { manifest, kind, files, url: new URL(c), origin };
  }
  return fail(`There's nothing to fetch at ${candidates[0]}`);
}

/**
 * Check that a project name is one that can be a folder name
 *
 * @param name The name
 */
function checkName(name) {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) fail(`'${name}' isn't a valid project name.  Use only letters, numbers, '_', and '-'.`);
}

/** Stop unless this is inside a workspace */
function requireWorkspace() {
  if (!fs.existsSync(path.join(root, "package.json"))) fail("This isn't inside a JetLag workspace (there's no package.json).  Run `npx jetlag2d init my-games` first.");
}

/**
 * Warn (don't stop) if this engine is older than the manifest says the code
 * needs
 *
 * @param manifest The manifest
 */
function warnIfEngineIsOld(manifest) {
  const installed = JSON.parse(fs.readFileSync(path.join(engineRoot, "package.json"), "utf8")).version;
  if (typeof manifest.minEngineVersion === "string" && compareVersions(installed, manifest.minEngineVersion) < 0) {
    console.warn(chalk.yellow(`\n  ! This game was written for jetlag2d ${manifest.minEngineVersion} or newer, and you have ${installed}.\n    It might not build.  \`npm install jetlag2d@latest\` will update it.`));
  }
}

/**
 * Anything that isn't the book gets confirmed first, because it's code that
 * will be run
 *
 * @param found   What `readManifest` found
 * @param report  The paths that would be written, for the list
 * @param trusted True if this is the book
 * @param options The command's options
 */
async function confirmUnlessTrusted(found, report, trusted, options) {
  if (trusted || options.dryRun || options.yes) return;
  console.log(`\nThis will copy ${found.files.length} files from ${found.url.origin}, which is not the JetLag book, into your workspace:\n${report.map((r) => `  ${r}`).join("\n")}`);
  console.log(`\nIt's code that you'll be running.  Only continue if you trust ${found.url.host}.`);
  if (!process.stdin.isTTY) return fail("Can't ask, because this isn't a terminal.  Use --yes to go ahead.");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question("\nContinue? [y/N] ");
  rl.close();
  if (!/^y(es)?$/i.test(answer.trim())) fail("Cancelled.  Nothing was written.");
}

/**
 * Download every file in a manifest, before anything is written
 *
 * @param found What `readManifest` found
 *
 * @returns The files, as `{ rel, data }`
 */
async function downloadAll(found) {
  return Promise.all(found.files.map(async (rel) => {
    const url = new URL(rel, found.url);
    if (url.origin !== found.url.origin) return fail(`${rel} isn't on the manifest's own site.`);
    const res = await fetchOrMissing(url.href, found.origin);
    if (!res) return fail(`${url.href} is missing.  The game may be out of date, or being updated.  Try again in a few minutes.`);
    return { rel, data: Buffer.from(await res.arrayBuffer()) };
  }));
}

/**
 * Make room for a project: if the folder exists, `--force` moves it to
 * `.jetlag-backups/`, and otherwise it's an error
 *
 * @param dest    The folder that the project will go in
 * @param shown   The folder's name, for messages
 * @param options The command's options
 */
function makeRoom(dest, shown, options) {
  if (!fs.existsSync(dest)) return;
  if (!options.force) {
    fail(`${shown} already exists.  Pick another name (add it to the end of the command), or use --force to replace it.\n    (--force saves the old folder in .jetlag-backups/ first.)`);
  }
}

/**
 * Move an existing project out of the way, to `.jetlag-backups/`
 *
 * @param dest  The folder
 * @param shown The folder's name, for messages
 * @param name  The project's name
 */
function backUp(dest, shown, name) {
  if (!fs.existsSync(dest)) return;
  const backup = path.join(root, ".jetlag-backups", `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  fs.renameSync(dest, backup);
  console.log(chalk.green(`  ✓ Moved the old ${shown} to ${path.relative(root, backup)}/`));
}

/**
 * Write a file, making its folder first
 *
 * @param to   Where it goes
 * @param data What is in it
 */
function writeFile(to, data) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, data);
}

/**
 * Copy a game into `src/<name>/`, the way `create` makes one: `<name>.ts`,
 * `<name>.html`, and `assets/`.  The entry file is renamed `<name>.ts`.
 *
 * @param found     What `readManifest` found
 * @param name      The project's name, or undefined to use the entry's
 * @param isTutorial True if this is from the book
 * @param options   The command's options
 */
async function fetchGame(found, name, isTutorial, options) {
  const { manifest, files } = found;
  if (typeof manifest.entry !== "string" || !manifest.entry.endsWith(".ts")) return fail("The manifest isn't well formed.");
  const entry = safeRelative(manifest.entry);
  if (!files.includes(entry)) return fail("The manifest doesn't list its own entry file.");
  name ??= path.posix.basename(entry, ".ts");
  checkName(name);
  // The entry point is renamed to match the project, so nothing else can already have that name
  if (files.includes(`${name}.ts`) && `${name}.ts` !== entry) return fail(`This game already has a file called ${name}.ts, so it can't be the project's name.  Choose another name.`);
  // The .html is made here, and the book never ships one, so a manifest can't supply it either
  if (files.includes(`${name}.html`)) return fail(`This game has a file called ${name}.html, which is the page that's made for it.  Choose another name.`);

  requireWorkspace();
  const shown = `src/${name}/`;
  const dest = path.join(srcFolder, name);
  makeRoom(dest, shown, options);
  warnIfEngineIsOld(manifest);
  const report = [...files.map((f) => `src/${name}/${f === entry ? `${name}.ts` : f}`), `src/${name}/${name}.html`];
  await confirmUnlessTrusted(found, report, isTutorial, options);
  const downloaded = await downloadAll(found);

  // The .html is made the way `create` makes it
  const html = fs.readFileSync(path.join(templateFolder, "game.html"), "utf8").replace('src="./game.js"', `src="./${name}.js"`);
  if (options.dryRun) {
    console.log(`\nDry run: would write\n${report.map((r) => `  ${r}`).join("\n")}\n`);
    return;
  }
  backUp(dest, shown, name);
  for (const { rel, data } of downloaded) writeFile(path.join(dest, rel === entry ? `${name}.ts` : rel), data);
  writeFile(path.join(dest, `${name}.html`), html);
  // Every project has an assets folder, even when it's empty (as `create` makes it)
  if (!files.some((f) => f.startsWith("assets/"))) writeFile(path.join(dest, "assets", ".gitkeep"), "");

  console.log(chalk.green(`\n  ✓ Created ${shown}`) + `\n${report.map((r) => `      ${r}`).join("\n")}`);
  console.log(`\nNext steps:\n  - Run ${chalk.green(`npm run serve ${name}`)} to play it\n  - Edit src/${name}/${name}.ts to change it\n`);
}

/**
 * Copy a server into `./<name>/`, next to `src/`, the way `create-server` makes
 * one.  A server is a stand-alone folder, with its own `package.json`.  Nothing
 * is installed or run: it's code you'll be running, with its own dependencies.
 *
 * @param found     What `readManifest` found
 * @param name      The folder's name, or undefined to use the manifest's
 * @param isTutorial True if this is from the book
 * @param options   The command's options
 */
async function fetchServer(found, name, isTutorial, options) {
  const { files } = found;
  if (!files.includes("package.json")) return fail("The manifest for a server needs to list its package.json.");
  name ??= path.posix.basename(found.url.pathname, ".jetlag");
  checkName(name);
  if (["src", "dist", "node_modules"].includes(name)) return fail(`'${name}' is a folder that the workspace already uses.  Choose another name for the server (add it to the end of the command).`);

  requireWorkspace();
  const shown = `${name}/`;
  const dest = path.join(root, name);
  makeRoom(dest, shown, options);
  // A server's .gitignore is called _gitignore on the web, because dotfiles don't always survive hosting
  const target = (rel) => (path.posix.basename(rel) === "_gitignore" ? path.posix.join(path.posix.dirname(rel), ".gitignore").replace(/^\.\//, "") : rel);
  const report = files.map((f) => `${name}/${target(f)}`);
  await confirmUnlessTrusted(found, report, isTutorial, options);
  const downloaded = await downloadAll(found);

  if (options.dryRun) {
    console.log(`\nDry run: would write\n${report.map((r) => `  ${r}`).join("\n")}\n`);
    return;
  }
  backUp(dest, shown, name);
  for (const { rel, data } of downloaded) writeFile(path.join(dest, target(rel)), data);

  console.log(chalk.green(`\n  ✓ Created ${shown}`) + `\n${report.map((r) => `      ${r}`).join("\n")}`);
  console.log(`\nNext steps:\n  - Run ${chalk.green(`cd ${name} && npm install && npm start`)} (this server has its own package.json, separate from your games)\n  - Read what's in ${name}/ before putting it on the internet\n  - Come back to your games with \`cd ..\`\n`);
}

/**
 * Copy a project (a game, or a server) into the workspace.  What it is comes
 * from its manifest, so the same command works for both.
 *
 * Safety:
 * - Files come only from the manifest's own web site, and a redirect to
 *   another site is refused
 * - Paths can't be absolute, or contain `..`, so nothing is written outside the
 *   new project
 * - Nothing is run or installed
 * - Everything is downloaded before anything is written
 * - Anything that isn't the book asks for confirmation first (`--yes` skips it)
 *
 * @param args    The words after `fetch`: `tutorial <game> [name]` or `<url> [name]`
 * @param options { base, force, dryRun, yes }
 */
async function fetchProject(args, options = {}) {
  const [source, ...rest] = args;
  if (!source) return fail("Say what to fetch: `npm run fetch tutorial 02/showcase`, or `npm run fetch <url of a .jetlag file>`.");
  const isTutorial = source === "tutorial";
  const location = isTutorial ? rest.shift() : undefined;
  const name = rest.shift();
  const base = (options.base ?? BOOK_URL).replace(/\/+$/, "");
  const found = await readManifest(manifestUrls(source, location, base));
  if (found.kind === "server") await fetchServer(found, name, isTutorial, options);
  else await fetchGame(found, name, isTutorial, options);
}

/**
 * Dispatch to the appropriate code based on the request given as a command
 * line argument.
 *
 * @param command The requested command
 * @param args    The (optional, command-dependent) arguments after it.  Words
 *                that start with `--` are options (only `fetch` has any).
 */
async function main(command, args) {
  const options = { force: args.includes("--force"), dryRun: args.includes("--dry-run"), yes: args.includes("--yes") };
  const baseAt = args.indexOf("--base");
  if (baseAt >= 0) options.base = args[baseAt + 1];
  const words = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--base");
  const arg = words[0];
  if (command === "create") {
    await create(arg);
  } else if (command === "fetch") {
    await fetchProject(words, options);
  } else if (command === "serve") {
    await serve(arg);
  } else if (command === "build") {
    await build(arg);
  } else if (command === "zip") {
    await zip(arg);
  } else if (command === "clean") {
    clean();
  } else if (command === "init") {
    await init(arg);
  } else if (command === "create-server") {
    createServer(arg);
  } else if (command === "help") {
    help();
  } else {
    help();
    if (command !== undefined) {
      console.log(chalk.red(`Unknown command '${command}'\n`));
      process.exitCode = 1;
    }
  }
}

// Run the requested operation
await main(process.argv[2], process.argv.slice(3));
