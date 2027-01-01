# Repository Guidelines

## Project Structure

- `src/` contains the React and TypeScript interface, agent workflows, model integrations, and local state.
- `src-tauri/` contains the Rust/Tauri desktop backend and native Windows integrations. Rust unit tests live with their modules.
- `scripts/` holds Node.js regression tests and development, packaging, and release utilities.
- `runtime/` contains bundled runtime entry points; `public/` contains static assets and local model/index data.
- `docs/` contains user, development, architecture, and release documentation. `third_party/` records external components and notices.

## Build, Test, and Development

Use Windows x64 with Node.js 22.19+ and npm. Desktop development also needs Rust stable with the MSVC toolchain, Visual Studio C++ build tools, the Windows SDK, and WebView2.

- `npm ci` installs locked dependencies and prepares ONNX resources.
- `npm run tauri -- dev` starts the desktop app. `npm run dev` starts the Vite frontend.
- `npm run build` runs TypeScript checks and creates the production frontend bundle.
- `npm run test:quick` runs deterministic Node.js regression tests. `npm run test:all` adds browser regressions.
- `cargo fmt --check --manifest-path src-tauri/Cargo.toml` checks Rust formatting.
- `cargo test --offline --locked --lib --manifest-path src-tauri/Cargo.toml` runs Rust library tests when dependencies are cached.

Browser tests need the Node.js Playwright module and Chromium. If the module is not resolvable from the project, set `EAICODING_PLAYWRIGHT_MODULE` to its absolute `index.mjs` path. See `docs/development.md` for setup and native test requirements.

## Coding Style and Tests

Match the surrounding TypeScript/TSX style. Use PascalCase for React components and types, camelCase for values and functions, and Rust's standard snake_case for functions and modules. Use `npm run build` for TypeScript validation and `cargo fmt` for Rust formatting.

Node regression tests use `scripts/test-*.mjs`. Rust tests are colocated with modules. Run the narrowest relevant test first, then broaden checks for cross-layer changes. Tests using a real Easy Language toolchain or external model service require separate local setup and should be reported distinctly from fixture-based tests.

## Commits and Pull Requests

Recent commits use concise Conventional Commit-style prefixes such as `feat:`, `fix:`, `test:`, and `chore:`. Keep commits focused. Pull requests should describe user-visible changes, list validation commands and results, link a related issue when applicable, and include screenshots for interface changes. State whether validation used a real Easy Language toolchain or model service.
