# Common development commands. Run `just` to list them.

default:
    @just --list

# Install dependencies from the lockfile
install:
    npm ci

# Start the API with reload and the Vite dev server
dev:
    npm run dev

# Build the web app into dist/
build:
    npm run build

# Bundle the server and the web app into build/npm/ (the npm package)
build-server: build
    npm run build:server

# Build the single executable build/sea/redpaw-server (set REDPAW_NODE when node is Homebrew's)
build-sea: build-server
    npm run build:sea

# Build the tray app and its installers into src-tauri/target/release/bundle/ (runs the steps above)
build-app:
    npm run build:app

# Build the project website into build/site/
build-docs:
    node site/build.ts

# Build the website and check internal links, anchors, and screenshot pairs
check-docs: build-docs
    python3 site/check.py

# Rebuild the app, capture light and dark screenshots, and rebuild the website
docs-screenshots: build
    node scripts/docs-screenshots.ts
    just build-docs

# Build and serve the project website on the first free loopback port from 8000 (requires Python 3)
serve-docs port="8000": build-docs
    python3 site/serve.py {{quote(port)}}

# Serve the built app on http://127.0.0.1:4317
start: build
    npm start

# Run the test suite (extra args go to vitest, e.g. `just test git`)
test *args:
    npx vitest run {{args}}

# Run tests in watch mode
test-watch:
    npx vitest

# Type-check without emitting files
typecheck:
    npm run typecheck

# Lint and check formatting with Biome (no changes made)
lint:
    npx biome check .

# Format code, organise imports and apply safe lint fixes
fmt:
    npx biome check --write .

# Also apply Biome's unsafe fixes (review the diff afterwards)
fix:
    npx biome check --write --unsafe .

# Run everything CI-style: lint, type-check, test, build
check: lint typecheck test build

# Remove build output
clean:
    rm -rf dist build
