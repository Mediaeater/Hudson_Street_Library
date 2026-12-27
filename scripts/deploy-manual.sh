#!/bin/bash

# Manual Deployment to GitHub Pages (bypasses GitHub Actions)
# Runs the full verification suite and pushes a clean copy of _site to gh-pages.

set -euo pipefail

echo "🚀 Manual Deployment to GitHub Pages"
echo "====================================="
echo ""

# Check if on main branch
CURRENT_BRANCH=$(git branch --show-current)
if [ "$CURRENT_BRANCH" != "main" ]; then
    echo "⚠️  Warning: You're on branch '$CURRENT_BRANCH', not 'main'"
    read -p "Continue anyway? (y/N) " -n 1 -r
    echo
    if [[ ! $REPLY =~ ^[Yy]$ ]]; then
        exit 1
    fi
fi

# Check for uncommitted changes
if ! git diff-index --quiet HEAD --; then
    echo "❌ Error: You have uncommitted changes"
    echo "   Commit or stash them first"
    exit 1
fi

# Resolve remote URL from git configuration
REMOTE_URL=$(git remote get-url origin)
if [ -z "$REMOTE_URL" ]; then
    echo "❌ Error: git remote 'origin' is not configured"
    exit 1
fi

# Build the site
echo "🔧 Building site..."
npm run build

if [ ! -d "_site" ]; then
    echo "❌ Error: _site directory not found"
    exit 1
fi

echo "✅ Build complete"
echo ""

# Run verification checks before deploying
echo "🧪 Running pre-deploy verification checks..."
SITE_DIR=_site npm test
node scripts/validate-design-system.js
node scripts/validate-jsonld.js
node scripts/verify-views.js
npm audit --audit-level=high
echo "✅ All verification checks passed"
echo ""

# Deploy from a clean temporary copy so _site/.git is never created or left behind
echo "📤 Deploying to gh-pages branch..."
DEPLOY_DIR=$(mktemp -d)
trap 'rm -rf "$DEPLOY_DIR"' EXIT

cp -a _site/. "$DEPLOY_DIR/"

(
    cd "$DEPLOY_DIR"
    git init -q
    git remote add origin "$REMOTE_URL"
    git add -A
    git commit -q -m "Deploy: $(date -u +'%Y-%m-%d %H:%M:%S UTC')"

    echo "🚀 Pushing to gh-pages..."
    git push origin HEAD:gh-pages --force
)

echo ""
echo "✅ Deployment complete!"
echo "🌐 Site: https://hudsonstreetlibrary.com"
echo "⏱️  Changes may take 1-2 minutes to appear"
echo ""
echo "💡 Tip: Clear your browser cache (Cmd+Shift+R) if you don't see changes"
