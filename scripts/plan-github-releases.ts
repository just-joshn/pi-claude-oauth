import invariant from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const name = 'pi-claude-oauth'
const repository = 'https://github.com/just-joshn/pi-claude-oauth'
const source = `git+${repository}@refs/heads/main`
const signer = `URI:${repository}/.github/workflows/stage-npm.yml@refs/heads/main`
const provenance = 'https://slsa.dev/provenance/v1'
const stableVersion = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/
const versionPattern =
  /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const firstVersion = '0.2.1'
const batchSize = 10
const MAX_NOTES_BYTES = 8_000
const MAX_PLAN_BYTES = 100_000
const MAX_GIT_OUTPUT_BYTES = 1_048_576
const MAX_NPM_OUTPUT_BYTES = 4_194_304

interface ReleaseIntent {
  version: string
  commit: string
  notes: string
  latest: boolean
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined
}

function array(value: unknown): unknown[] {
  invariant.ok(Array.isArray(value), 'Expected an array')
  return value
}

function compareVersions(a: string, b: string): number {
  const right = b.split('.').map(BigInt)
  for (const [i, part] of a.split('.').map(BigInt).entries()) {
    const other = right[i]
    invariant.ok(other !== undefined)
    if (part !== other) return part > other ? 1 : -1
  }
  return 0
}

function isVersion(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = versionPattern.exec(value)
  if (!match) return false
  const prerelease = match[1]
  return prerelease === undefined || !prerelease.split('.').some((identifier) => /^0[0-9]+$/.test(identifier))
}

export function missingReleases(view: unknown, releases: unknown): { versions: string[]; latest: string } {
  const [registry, ...others] = array(view)
  invariant.ok(registry && others.length === 0, 'npm must report exactly one version')
  const latest = field(registry, 'dist-tags.latest')
  invariant.ok(isVersion(latest), 'npm must report a valid latest tag')
  const registryVersions = array(field(registry, 'versions'))
  invariant.ok(registryVersions.every(isVersion), 'Invalid npm version')
  invariant.ok(registryVersions.includes(latest), 'npm latest tag is not in versions')
  const released = new Set(
    array(releases)
      .flatMap(array)
      .map((release) => {
        const draft = field(release, 'draft')
        const tag = field(release, 'tag_name')
        invariant.ok(typeof draft === 'boolean' && typeof tag === 'string' && tag.length > 0, 'Invalid GitHub release')
        return draft ? null : tag
      })
  )
  const versions = registryVersions.filter(
    (version) =>
      stableVersion.test(version) && compareVersions(version, firstVersion) >= 0 && !released.has(`v${version}`)
  )
  return { versions: [...new Set(versions)].sort(compareVersions).slice(0, batchSize), latest }
}

export function provenCommit(audit: unknown, version: string): string {
  invariant.equal(array(field(audit, 'invalid')).length, 0, 'npm signature verification failed')
  invariant.equal(array(field(audit, 'missing')).length, 0, 'npm signatures are missing')
  const pkg = array(field(audit, 'verified')).find(
    (entry) => field(entry, 'name') === name && field(entry, 'version') === version
  )
  invariant.ok(pkg, `npm did not verify ${name}@${version}`)
  const [attestation, ...others] = array(field(pkg, 'attestationBundles')).filter(
    (entry) => field(entry, 'predicateType') === provenance
  )
  invariant.ok(attestation && others.length === 0, 'Expected one verified npm provenance attestation')

  const bundle = field(attestation, 'bundle')
  const certificate = field(field(field(bundle, 'verificationMaterial'), 'certificate'), 'rawBytes')
  invariant.ok(typeof certificate === 'string', 'Expected a signing certificate')
  invariant.equal(
    new X509Certificate(Buffer.from(certificate, 'base64')).subjectAltName,
    signer,
    'Unexpected npm signer'
  )

  const payload = field(field(bundle, 'dsseEnvelope'), 'payload')
  invariant.ok(typeof payload === 'string', 'Expected a signed provenance statement')
  const statement: unknown = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'))
  invariant.equal(field(statement, 'predicateType'), provenance)
  const build = field(field(statement, 'predicate'), 'buildDefinition')
  const [dependency, ...rest] = array(field(build, 'resolvedDependencies')).filter(
    (entry) => field(entry, 'uri') === source
  )
  invariant.ok(dependency && rest.length === 0, 'Expected one source commit from main')
  const commit = field(field(dependency, 'digest'), 'gitCommit')
  invariant.ok(typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit), 'Expected a full source commit SHA')
  return commit
}

export function releaseNotes(changelog: string, version: string): string {
  const sections = changelog.split(/^## /m).slice(1)
  const section = sections.find((entry) => entry.split(/\s/, 1)[0] === version)
  invariant.ok(section, `Missing changelog entry for ${version}`)
  const notes = section.slice(section.indexOf('\n') + 1).trim()
  invariant.ok(notes && section.includes('\n'), `Empty changelog entry for ${version}`)
  invariant.ok(Buffer.byteLength(notes) <= MAX_NOTES_BYTES, `Changelog entry for ${version} exceeds 8 KB`)
  return `${notes}\n\n[View on npm](https://www.npmjs.com/package/${name}/v/${version})`
}

function git(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', timeout: 15_000, maxBuffer: MAX_GIT_OUTPUT_BYTES })
}

function withNpm<T>(use: (npm: (args: string[], cwd?: string) => unknown, root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'npm-release-sync-'))
  const { PATH } = process.env
  try {
    return use((args, cwd = root) => {
      const output = execFileSync('npm', args, {
        cwd,
        env: Object.fromEntries([
          ['PATH', PATH],
          ['HOME', root],
          ['NPM_CONFIG_USERCONFIG', join(root, '.npmrc')],
          ['NPM_CONFIG_REGISTRY', 'https://registry.npmjs.org/'],
          ['NPM_CONFIG_FETCH_RETRIES', '1'],
          ['NPM_CONFIG_UPDATE_NOTIFIER', 'false'],
          ['NPM_CONFIG_IGNORE_SCRIPTS', 'true'],
          ['NPM_CONFIG_ALLOW_GIT', 'none'],
          ['NPM_CONFIG_ALLOW_REMOTE', 'none'],
          ['NPM_CONFIG_ALLOW_FILE', 'none'],
          ['NPM_CONFIG_ALLOW_DIRECTORY', 'none']
        ]),
        encoding: 'utf8',
        timeout: 90_000,
        maxBuffer: MAX_NPM_OUTPUT_BYTES
      })
      return JSON.parse(output)
    }, root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function plan(releases: unknown): ReleaseIntent[] {
  return withNpm((npm, root) => {
    const { versions, latest } = missingReleases(
      npm(['view', name, 'versions', 'dist-tags.latest', '--json']),
      releases
    )
    return versions.map((version) => {
      const cwd = mkdtempSync(join(root, 'version-'))
      writeFileSync(join(cwd, 'package.json'), '{"private":true}\n')
      npm(
        [
          'install',
          '--json',
          '--ignore-scripts',
          '--no-audit',
          '--no-fund',
          '--legacy-peer-deps',
          '--save-exact',
          `${name}@${version}`
        ],
        cwd
      )
      const commit = provenCommit(
        npm(['audit', 'signatures', '--json', '--include-attestations', '--legacy-peer-deps'], cwd),
        version
      )
      git(['merge-base', '--is-ancestor', commit, 'HEAD'])
      const manifest: unknown = JSON.parse(git(['show', `${commit}:package.json`]))
      invariant.equal(field(manifest, 'name'), name)
      invariant.equal(field(manifest, 'version'), version)
      return {
        version,
        commit,
        notes: releaseNotes(git(['show', `${commit}:CHANGELOG.md`]), version),
        latest: latest === version
      }
    })
  })
}

const entryPoint = process.argv[1]
if (entryPoint && pathToFileURL(entryPoint).href === import.meta.url) {
  const releaseList = process.argv[2]
  invariant.ok(releaseList, 'Pass the paginated GitHub release list')
  const output = JSON.stringify(plan(JSON.parse(readFileSync(releaseList, 'utf8'))))
  invariant.ok(Buffer.byteLength(output) <= MAX_PLAN_BYTES, 'Release plan exceeds 100 KB')
  process.stdout.write(output)
}
