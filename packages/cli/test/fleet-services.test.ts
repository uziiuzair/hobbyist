// The pieces of the fleet's system services that need no service manager:
// the pinned releases (releases.ts), the unit and plist install.sh writes
// (service-files.ts, install-files.ts), the systemd and launchd managers
// with a fake command runner (services.ts), Headscale's config and CLI
// answers (headscale.ts), etcd's config (etcd-config.ts), and the tailscale
// runner tailnet.ts gained for `tailscale up`.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseEtcdEnv, renderEtcdEnv } from '../src/daemon/fleet/etcd-config.js'
import { headscaleCli, parseNodes, parsePreAuthKey, parseUsers, renderHeadscaleConfig } from '../src/daemon/fleet/headscale.js'
import { prefixRangeEnd } from '../src/daemon/fleet/index-client.js'
import { installFiles } from '../src/daemon/fleet/install-files.js'
import { ETCD, HEADSCALE, TAILSCALE, TAILSCALE_RANGE, checkTailscaleVersion, compareVersions, platformOf, shellAssignments, tailscaleVersionSupported } from '../src/daemon/fleet/releases.js'
import { authorityDaemonUnit, etcdLaunchdPlist, etcdSystemdUnit } from '../src/daemon/fleet/service-files.js'
import { launchdServiceManager, systemdServiceManager, type CommandRunner } from '../src/daemon/fleet/services.js'
import { groupIdFrom } from '../src/daemon/fleet/system.js'
import { runTailscale, type TailscaleExec } from '../src/daemon/tailnet.js'

// --- releases ----------------------------------------------------------------

test('every pinned asset has a sha256 and a URL on the project\'s own release host', () => {
  for (const [release, host] of [
    [HEADSCALE, 'https://github.com/juanfont/headscale/releases/download/v0.29.7/'],
    [ETCD, 'https://github.com/etcd-io/etcd/releases/download/v3.6.17/'],
    [TAILSCALE, 'https://pkgs.tailscale.com/stable/'],
  ] as const) {
    const assets = Object.values(release.assets)
    assert.ok(assets.length > 0)
    for (const asset of assets) {
      assert.match(asset.sha256, /^[0-9a-f]{64}$/)
      assert.ok(asset.url.startsWith(host), asset.url)
      assert.ok(asset.url.endsWith(`/${asset.file}`))
      assert.ok(asset.file.includes(release.version))
    }
  }
  assert.deepEqual(Object.keys(HEADSCALE.assets).sort(), ['linux-amd64', 'linux-arm64'])
  assert.deepEqual(Object.keys(ETCD.assets).sort(), ['darwin-amd64', 'darwin-arm64', 'linux-amd64', 'linux-arm64'])
})

test('Tailscale: refused below 1.80.0, warned above the newest checked, build suffixes allowed', () => {
  assert.equal(checkTailscaleVersion('1.80.0'), 'supported')
  assert.equal(checkTailscaleVersion('1.104.7'), 'supported')
  assert.equal(checkTailscaleVersion('1.104.7-t1234abcd-gdeadbeef'), 'supported')
  assert.equal(checkTailscaleVersion('1.78.1'), 'too-old')
  assert.equal(checkTailscaleVersion('1.106.6'), 'newer-than-tested')
  assert.equal(checkTailscaleVersion('2.0.0'), 'newer-than-tested')
  assert.equal(checkTailscaleVersion('nonsense'), 'unknown')
  // 1.106 and later are kept: only below the minimum, or not a version, is refused.
  assert.equal(tailscaleVersionSupported('1.106.6'), true)
  assert.equal(tailscaleVersionSupported('1.78.1'), false)
  assert.equal(tailscaleVersionSupported('nonsense'), false)
  assert.equal(compareVersions('1.9.0', '1.10.0'), -1)
})

test('install.sh decides a Tailscale version as releases.ts does', () => {
  const script = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'scripts', 'fleet-install.sh')
  for (const version of ['1.80.0', '1.104.7', '1.104.7-t1234abcd', '1.104.10', '1.106.6', '2.0.0', '1.79.9', '1.78.1', 'nonsense']) {
    const verdict = execFileSync(
      'bash',
      ['-c', `TAILSCALE_MIN=${TAILSCALE_RANGE.min} TAILSCALE_TESTED=${TAILSCALE_RANGE.newestTested}; . "$0"; fleet_tailscale_verdict "$1"`, script, version],
      { encoding: 'utf8' }
    ).trim()
    assert.equal(verdict, checkTailscaleVersion(version), version)
  }
})

test('platforms from uname', () => {
  assert.equal(platformOf('Linux', 'x86_64'), 'linux-amd64')
  assert.equal(platformOf('Linux', 'aarch64'), 'linux-arm64')
  assert.equal(platformOf('Darwin', 'arm64'), 'darwin-arm64')
  assert.equal(platformOf('Linux', 'riscv64'), null)
  assert.equal(platformOf('FreeBSD', 'amd64'), null)
})

test('shell assignments: every value quoted and plain, and empty for a tool with no build', () => {
  const linux = shellAssignments('linux-arm64')
  for (const line of linux.trim().split('\n')) assert.match(line, /^[A-Z0-9_]+='[A-Za-z0-9._:/+-]*'$/)
  assert.match(linux, /^HEADSCALE_SHA256='a68f258a2a13a87321671f8cc613500986ffc40d0d2eacfdbf0b890b8b94227e'$/m)
  assert.match(linux, /^TAILSCALE_MIN='1\.80\.0'$/m)
  const mac = shellAssignments('darwin-arm64')
  assert.match(mac, /^HEADSCALE_URL=''$/m)
  assert.match(mac, /^TAILSCALE_URL=''$/m)
  assert.match(mac, /^ETCD_FILE='etcd-v3\.6\.17-darwin-arm64\.zip'$/m)
})

test('install-files: the commands install.sh runs', () => {
  assert.equal(installFiles(['pins', 'Linux', 'x86_64']), shellAssignments('linux-amd64'))
  assert.match(installFiles(['etcd-unit', '/usr/local/bin/etcd', '/root/.hobby/fleet/etcd/etcd.env']), /^EnvironmentFile=\/root\/\.hobby\/fleet\/etcd\/etcd\.env$/m)
  assert.match(installFiles(['etcd-plist', '/usr/local/bin/etcd', '/var/root/.hobby/fleet/etcd/etcd.env', '/var/log/hobby-etcd.log']), /<plist/)
  assert.match(installFiles(['authority-unit', '/usr/local/bin/hobby']), /ExecStart=\/usr\/local\/bin\/hobby daemon/)
  assert.throws(() => installFiles(['pins', 'Linux']), /takes 2 arguments/)
  assert.throws(() => installFiles(['pins', 'Plan9', 'x86_64']), /no fleet build/)
  assert.throws(() => installFiles(['bogus']), /unknown command/)
})

test('install-files runs as a script and fails with exit 2 and a reason', () => {
  const script = fileURLToPath(new URL('../src/daemon/fleet/install-files.js', import.meta.url))
  assert.equal(execFileSync(process.execPath, [script, 'pins', 'Linux', 'aarch64'], { encoding: 'utf8' }), shellAssignments('linux-arm64'))
  assert.throws(
    () => execFileSync(process.execPath, [script, 'etcd-unit', 'relative/etcd', '/x.yml'], { stdio: 'pipe' }),
    (err: { status: number; stderr: Buffer }) => err.status === 2 && /must be an absolute path/.test(err.stderr.toString())
  )
})

// --- service definitions -------------------------------------------------------

const ETCD_OPTS = { etcdBin: '/usr/local/bin/etcd', envFile: '/root/.hobby/fleet/etcd/etcd.env' }

test('hobby-etcd.service: etcd.env only, no config file, root, restarts forever, waits for tailscaled, starts only once configured', () => {
  const unit = etcdSystemdUnit(ETCD_OPTS)
  const lines = unit.split('\n')
  for (const line of [
    '[Unit]',
    'After=network-online.target tailscaled.service',
    'ConditionPathExists=/root/.hobby/fleet/etcd/etcd.env',
    'StartLimitIntervalSec=0',
    '[Service]',
    'Type=notify',
    'User=root',
    'EnvironmentFile=/root/.hobby/fleet/etcd/etcd.env',
    'ExecStart=/usr/local/bin/etcd',
    'Restart=always',
    'RestartSec=5s',
    '[Install]',
    'WantedBy=multi-user.target',
  ]) {
    assert.ok(lines.includes(line), `missing ${line}`)
  }
  assert.doesNotMatch(unit, /docker/i)
  assert.doesNotMatch(unit, /--config-file/)
  assert.doesNotMatch(unit, /\u2014/)
  assert.throws(() => etcdSystemdUnit({ ...ETCD_OPTS, envFile: '/a b/etcd.env' }), /plain characters/)
  assert.throws(() => etcdSystemdUnit({ ...ETCD_OPTS, envFile: '/x\nExecStartPre=/bin/sh' }), /plain characters/)
})

test('the authority daemon unit does not require docker.service', () => {
  const unit = authorityDaemonUnit({ hobbyBin: '/usr/local/bin/hobby' })
  assert.doesNotMatch(unit.split('\n').filter((l) => !l.startsWith('#')).join('\n'), /docker/i)
  assert.ok(unit.split('\n').includes('ExecStart=/usr/local/bin/hobby daemon'))
  assert.ok(unit.split('\n').includes('User=root'))
  assert.ok(unit.split('\n').includes('RestartForceExitStatus=75'))
  // Authority mode: the fleet listener, no proxy, Caddy or containers.
  assert.ok(unit.split('\n').includes('Environment=HOBBY_FLEET_ROLE=authority'))
})

test('sh.hobbyist.etcd.plist: label, arguments, disabled until enabled, kept alive', () => {
  const plist = etcdLaunchdPlist({ ...ETCD_OPTS, envFile: '/var/root/.hobby/fleet/etcd/etcd.env', logFile: '/var/log/hobby-etcd.log' })
  assert.match(plist, /<key>Label<\/key>\s*<string>sh\.hobbyist\.etcd<\/string>/)
  // sh exports etcd.env and execs etcd, as EnvironmentFile= does on Linux.
  assert.match(
    plist,
    /<key>ProgramArguments<\/key>\s*<array>\s*<string>\/bin\/sh<\/string>\s*<string>-c<\/string>\s*<string>set -a; \. "\$0"; exec "\$1"<\/string>\s*<string>\/var\/root\/\.hobby\/fleet\/etcd\/etcd\.env<\/string>\s*<string>\/usr\/local\/bin\/etcd<\/string>\s*<\/array>/
  )
  assert.match(plist, /<key>Disabled<\/key>\s*<true\/>/)
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/)
  assert.match(plist, /<key>UserName<\/key>\s*<string>root<\/string>/)
})

test('the plist is a valid property list (plutil, on macOS)', { skip: process.platform !== 'darwin' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'hobby-plist-'))
  const file = join(dir, 'sh.hobbyist.etcd.plist')
  writeFileSync(file, etcdLaunchdPlist({ ...ETCD_OPTS, logFile: '/var/log/hobby-etcd.log' }))
  assert.match(execFileSync('plutil', ['-lint', file], { encoding: 'utf8' }), /OK/)
  const json = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }))
  assert.deepEqual(json.ProgramArguments, ['/bin/sh', '-c', 'set -a; . "$0"; exec "$1"', ETCD_OPTS.envFile, '/usr/local/bin/etcd'])
  assert.equal(json.Disabled, true)
  assert.equal(json.ThrottleInterval, 5)
})

// --- service managers ----------------------------------------------------------

function recorder(failing: (file: string, args: readonly string[]) => boolean = () => false): { run: CommandRunner; calls: string[] } {
  const calls: string[] = []
  const run: CommandRunner = async (file, args) => {
    calls.push(`${file} ${args.join(' ')}`)
    if (failing(file, args)) throw new Error('exit status 1: no such unit')
    return { stdout: '', stderr: '' }
  }
  return { run, calls }
}

test('systemd: restart enables then restarts, start is enable --now, stop, installed is systemctl cat', async () => {
  const { run, calls } = recorder((_f, args) => args[0] === 'cat' && args[1] === 'headscale.service')
  const sm = systemdServiceManager(run)
  await sm.restart('etcd')
  await sm.start('tailscaled')
  await sm.stop('etcd')
  assert.equal(await sm.installed('etcd'), true)
  assert.equal(await sm.installed('headscale'), false)
  assert.deepEqual(calls, [
    'systemctl enable hobby-etcd.service',
    'systemctl restart hobby-etcd.service',
    'systemctl enable --now tailscaled.service',
    'systemctl stop hobby-etcd.service',
    'systemctl cat hobby-etcd.service',
    'systemctl cat headscale.service',
  ])
})

test('systemd: a failed restart names the unit and where its log is', async () => {
  const { run } = recorder((_f, args) => args[0] === 'restart')
  await assert.rejects(systemdServiceManager(run).restart('headscale'), (err: Error & { hint?: string }) => {
    assert.match(err.message, /I could not restart headscale: exit status 1/)
    assert.match(err.hint ?? '', /journalctl -u headscale\.service/)
    return true
  })
})

test('launchd: a job not loaded yet is enabled, bootstrapped from its plist, then kickstarted', async () => {
  const { run, calls } = recorder((_f, args) => args[0] === 'print')
  const sm = launchdServiceManager(run, { daemonsDir: '/Library/LaunchDaemons', exists: (p) => p.endsWith('sh.hobbyist.etcd.plist') })
  await sm.restart('etcd')
  assert.deepEqual(calls, [
    'launchctl enable system/sh.hobbyist.etcd',
    'launchctl print system/sh.hobbyist.etcd',
    'launchctl bootstrap system /Library/LaunchDaemons/sh.hobbyist.etcd.plist',
    'launchctl kickstart -k system/sh.hobbyist.etcd',
  ])
  assert.equal(await sm.installed('etcd'), true)
  assert.equal(await sm.installed('tailscaled'), false)
  assert.equal(await sm.installed('headscale'), false)
})

test('launchd: a loaded job is kickstarted without a bootstrap; start does not kill it; stop boots it out', async () => {
  const { run, calls } = recorder()
  const sm = launchdServiceManager(run)
  await sm.restart('tailscaled')
  await sm.start('etcd')
  await sm.stop('etcd')
  assert.deepEqual(calls, [
    'launchctl enable system/com.tailscale.tailscaled',
    'launchctl print system/com.tailscale.tailscaled',
    'launchctl kickstart -k system/com.tailscale.tailscaled',
    'launchctl enable system/sh.hobbyist.etcd',
    'launchctl print system/sh.hobbyist.etcd',
    'launchctl kickstart system/sh.hobbyist.etcd',
    'launchctl bootout system/sh.hobbyist.etcd',
  ])
  await assert.rejects(sm.restart('headscale'), /headscale does not run on macOS/)
})

// --- Headscale -----------------------------------------------------------------

test('Headscale config: public relays only when asked for, and the state directory throughout', () => {
  const off = renderHeadscaleConfig({ host: 'auth.acme.test', tls: { mode: 'acme', email: 'ops@acme.test' } })
  assert.match(off, /^acme_email: "ops@acme\.test"$/m)
  assert.match(off, /^ {2}urls: \[\]$/m)
  assert.match(off, /^disable_check_updates: true$/m)
  assert.match(off, /^ {2}magic_dns: false$/m)
  const on = renderHeadscaleConfig({ host: 'auth.acme.test', tls: { mode: 'acme' }, publicDerp: true, stateDir: '/srv/hs' })
  assert.match(on, /^ {4}- https:\/\/controlplane\.tailscale\.com\/derpmap\/default$/m)
  assert.match(on, /^ {2}private_key_path: "\/srv\/hs\/noise_private\.key"$/m)
  assert.match(on, /^tls_letsencrypt_cache_dir: "\/srv\/hs\/cache"$/m)
  assert.doesNotMatch(on, /\/var\/lib\/headscale/)
})

test('Headscale CLI answers: users, nodes (null when empty) and a pre-auth key', () => {
  assert.deepEqual(parseUsers('[{"id":1,"name":"fleet","created_at":{}}]'), [{ id: '1', name: 'fleet' }])
  assert.deepEqual(parseUsers('null'), [])
  assert.deepEqual(parseNodes('[{"id":3,"name":"authority","given_name":"authority","ip_addresses":["100.64.0.1","fd7a:115c:a1e0::1"],"user":{"id":1,"name":"fleet"}}]'), [
    { id: '3', name: 'authority', givenName: 'authority', ipAddresses: ['100.64.0.1', 'fd7a:115c:a1e0::1'], user: 'fleet', preAuthKeyId: null },
  ])
  // The key a node joined with, as Headscale v0.29 lists it.
  assert.equal(parseNodes('[{"id":4,"name":"b","ip_addresses":["100.64.0.2"],"pre_auth_key":{"id":7,"used":true}}]')[0]?.preAuthKeyId, '7')
  assert.deepEqual(parsePreAuthKey('{"id":1,"key":"abc123","reusable":false}'), { id: '1', key: 'abc123' })
  assert.throws(() => parsePreAuthKey('{"id":1}'), /did not carry one/)
  assert.throws(() => parsePreAuthKey('{"key":"abc"}'), /did not carry its id/)
  assert.throws(() => parseUsers('Error: connection refused'), /was not JSON/)
})

test('Headscale CLI: the exact commands, and a failure says Headscale failed', async () => {
  const calls: string[] = []
  const run: CommandRunner = async (file, args) => {
    calls.push(`${file} ${args.join(' ')}`)
    if (args[0] === 'preauthkeys') return { stdout: '{"id":"5","key":"k1"}', stderr: '' }
    if (args[0] === 'nodes' && args[1] === 'delete') return { stdout: '', stderr: '' }
    if (args[0] === 'nodes') throw new Error('dial unix /var/run/headscale/headscale.sock: connect: no such file')
    return { stdout: '[]', stderr: '' }
  }
  const hs = headscaleCli(run)
  await hs.createUser('fleet')
  assert.deepEqual(await hs.createPreAuthKey('1', '10m'), { id: '5', key: 'k1' })
  await hs.ping()
  await assert.rejects(hs.listNodes(), /headscale nodes list failed: dial unix/)
  await hs.deleteNode('4')
  assert.deepEqual(calls, [
    'headscale users create fleet',
    'headscale preauthkeys create --user 1 --expiration 10m -o json',
    'headscale users list -o json',
    'headscale nodes list -o json',
    'headscale nodes delete --identifier 4 --force',
  ])
})

test('the headscale group id from /etc/group', () => {
  assert.equal(groupIdFrom('root:x:0:\nheadscale:x:998:\n', 'headscale'), 998)
  assert.equal(groupIdFrom('root:x:0:\n', 'headscale'), null)
})

// --- etcd ----------------------------------------------------------------------

test('etcd.env: several members, an IPv6 mesh address, a learner joining an existing cluster, the peer list', () => {
  const text = renderEtcdEnv({
    name: 'node-b',
    meshIp: 'fd7a:115c:a1e0::2',
    dataDir: '/d',
    clusterState: 'existing',
    initialCluster: [
      { name: 'authority', meshIp: '100.64.0.1' },
      { name: 'node-b', meshIp: 'fd7a:115c:a1e0::2' },
    ],
    clusterToken: 'hobby-acme',
    serverCert: '/c/s.crt',
    serverKey: '/c/s.key',
    peerCert: '/c/p.crt',
    peerKey: '/c/p.key',
    fleetCa: '/ca/f.crt',
    peerCa: '/ca/p.crt',
    peerCrl: '/e/peer.crl',
  })
  const vars = parseEtcdEnv(text)
  assert.equal(vars.ETCD_LISTEN_CLIENT_URLS, 'https://[fd7a:115c:a1e0::2]:2379')
  assert.equal(vars.ETCD_INITIAL_CLUSTER, 'authority=https://100.64.0.1:2380,node-b=https://[fd7a:115c:a1e0::2]:2380')
  assert.equal(vars.ETCD_INITIAL_CLUSTER_STATE, 'existing')
  // The reason for the env file: etcd takes the list as a variable.
  assert.equal(vars.ETCD_PEER_CRL_FILE, '/e/peer.crl')
  // Every line is a comment or NAME='value', which systemd and sh read alike.
  for (const line of text.split('\n').filter((l) => l !== '' && !l.startsWith('#'))) assert.match(line, /^ETCD_[A-Z_]+='[^']*'$/)
  // The same values through sh, as the plist reads them.
  const shell = execFileSync('/bin/sh', ['-c', 'set -a; . "$0"; printf %s "$ETCD_INITIAL_CLUSTER"', writeTemp(text)], { encoding: 'utf8' })
  assert.equal(shell, vars.ETCD_INITIAL_CLUSTER)
  const odd = { name: 'n', meshIp: '100.64.0.2', dataDir: '/d', clusterState: 'new' as const, initialCluster: [], clusterToken: 't', serverCert: '', serverKey: '', peerCert: '', peerKey: '', fleetCa: '', peerCa: '', peerCrl: '' }
  assert.throws(() => renderEtcdEnv({ ...odd, dataDir: "/it's" }), /quote/)
  // A member name is held to plain characters before that (review M4).
  assert.throws(() => renderEtcdEnv({ ...odd, name: "it's" }), /not one I put in a cluster list/)
})

function writeTemp(text: string): string {
  const file = join(mkdtempSync(join(tmpdir(), 'hobby-env-')), 'etcd.env')
  writeFileSync(file, text)
  return file
}

test('the end of a prefix range', () => {
  assert.equal(prefixRangeEnd('/hobby/v1/').toString(), '/hobby/v10')
  assert.deepEqual([...prefixRangeEnd('aÿ')], [0x61, 0xc3, 0xc0])
})

// --- tailscale up ----------------------------------------------------------------

test('runTailscale moves past a missing binary but not past a tailscale that ran and failed', async () => {
  const tried: string[] = []
  const exec: TailscaleExec = (file, args, _opts, done) => {
    tried.push(`${file} ${args.join(' ')}`)
    if (file === 'tailscale') {
      done(Object.assign(new Error('spawn tailscale ENOENT'), { code: 'ENOENT' }), '')
    } else {
      // As execFile fails: the reason on stderr, the command line in the
      // message, which runTailscale never repeats (review S1).
      done(Object.assign(new Error(`Command failed: ${file} ${args.join(' ')}`), { code: 1 }), '', 'backend error: invalid key\n')
    }
  }
  await assert.rejects(runTailscale(['up', '--timeout', '60s'], { exec }), /^Error: tailscale up failed: backend error: invalid key$/)
  assert.deepEqual(tried, ['tailscale up --timeout 60s', '/usr/local/bin/tailscale up --timeout 60s'])

  const ok: TailscaleExec = (_file, _args, _opts, done) => done(null, 'fine')
  assert.equal(await runTailscale(['version'], { exec: ok }), 'fine')
  const none: TailscaleExec = (_file, _args, _opts, done) => done(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), '')
  await assert.rejects(runTailscale(['version'], { exec: none }), /no tailscale binary found/)
})
