#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

version=${1:?usage: scripts/package-release.sh vX.Y.Z OUTPUT_DIRECTORY}
out=${2:?usage: scripts/package-release.sh vX.Y.Z OUTPUT_DIRECTORY}
if [[ ! $version =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$ ]]; then
    echo "invalid release version: $version" >&2
    exit 2
fi
if [[ -n $(git status --porcelain) ]]; then
    echo "release source tree must be clean" >&2
    exit 1
fi

commit=$(git rev-parse HEAD)
source_epoch=$(git show -s --format=%ct HEAD)
stage=$(mktemp -d "${TMPDIR:-/tmp}/synalogue-release.XXXXXX")
trap 'rm -rf "$stage"' EXIT
pkg="$stage/synalogue"
archive_name="synalogue-${version}-linux-x86_64.tar.gz"

(cd web && npm ci --no-audit --no-fund && npm run build)
cargo build --release --locked

install -d "$pkg/web" "$pkg/scripts" "$pkg/deploy"
install -m 0755 target/release/synalogue "$pkg/synalogue"
cp -a web/dist "$pkg/web/dist"
cp -a migrations "$pkg/migrations"
cp -a scripts/backup.py scripts/retention.sql scripts/package-release.sh scripts/deploy.py "$pkg/scripts/"
cp -a deploy/. "$pkg/deploy/"
cp -a README.md LICENSE docs "$pkg/"
if [[ -d tools ]]; then
    cp -a tools "$pkg/tools"
fi
cat > "$pkg/BUILD-PROVENANCE.txt" <<EOF
Source repository: https://github.com/organic4597/SynaLogue.git
Source commit: $commit
Version: $version
Built at: $(date -u +%Y-%m-%dT%H:%M:%SZ)
Build system: $(uname -srm)
Rust: $(rustc --version)
Node: $(node --version)
EOF
(
    cd "$pkg"
    find . -type f ! -name SHA256SUMS -printf '%P\0' \
        | sort -z \
        | xargs -0 sha256sum > SHA256SUMS
)

mkdir -p "$out"
out=$(cd "$out" && pwd)
archive="$out/$archive_name"
tar --sort=name --mtime="@$source_epoch" --owner=0 --group=0 --numeric-owner \
    -czf "$archive" -C "$stage" synalogue
cp "$pkg/BUILD-PROVENANCE.txt" "$out/BUILD-PROVENANCE.txt"
(
    cd "$out"
    sha256sum "$archive_name" BUILD-PROVENANCE.txt > SHA256SUMS
    sha256sum -c SHA256SUMS
)
gzip -t "$archive"
for required in \
    synalogue/synalogue \
    synalogue/web/dist/index.html \
    synalogue/migrations/0018_hardening.sql \
    synalogue/scripts/backup.py \
    synalogue/scripts/retention.sql \
    synalogue/scripts/package-release.sh \
    synalogue/scripts/deploy.py \
    synalogue/deploy/synalogue.service \
    synalogue/deploy/synalogue-postgres.service \
    synalogue/deploy/synalogue-backup.service \
    synalogue/deploy/synalogue-backup.timer \
    synalogue/deploy/synalogue-retention.service \
    synalogue/deploy/synalogue-retention.timer \
    synalogue/deploy/bootstrap-roles.sql \
    synalogue/deploy/bootstrap-maintenance.sql \
    synalogue/deploy/bootstrap-operator.sql \
    synalogue/deploy/app.env.example \
    synalogue/deploy/postgres.env.example \
    synalogue/deploy/backup.env.example \
    synalogue/deploy/README.md \
    synalogue/deploy/pg_dump \
    synalogue/deploy/pg_restore \
    synalogue/README.md \
    synalogue/LICENSE \
    synalogue/web/dist/licenses/@rhwp/core/LICENSE \
    synalogue/web/dist/licenses/@silurus/ooxml/LICENSE \
    synalogue/web/dist/licenses/@silurus/ooxml/THIRD_PARTY_NOTICES.md \
    synalogue/docs/architecture.md \
    synalogue/tools/synalogue-mcp/index.mjs \
    synalogue/tools/synalogue-mcp/README.md \
    synalogue/tools/synalogue-mcp/skills/synalogue/SKILL.md \
    synalogue/BUILD-PROVENANCE.txt \
    synalogue/SHA256SUMS
do
    tar -tzf "$archive" "$required" >/dev/null
done
for migration in migrations/*.sql; do
    tar -tzf "$archive" "synalogue/$migration" >/dev/null
done
printf 'release package: %s\nsource commit: %s\n' "$archive" "$commit"