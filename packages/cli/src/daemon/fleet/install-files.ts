// What install.sh asks of the TypeScript side when it installs a fleet node,
// so the pinned versions (releases.ts) and the service definitions
// (service-files.ts) have one source that the unit tests also read. Run with
// bun straight from the source tree:
//
//   bun packages/cli/src/daemon/fleet/install-files.ts pins <uname -s> <uname -m>
//   bun ... etcd-unit <etcd binary> <config file>
//   bun ... etcd-plist <etcd binary> <config file> <log file>
//   bun ... authority-unit <hobby binary>
//
// Each prints to stdout and exits 0, or prints a reason to stderr and exits 2.

import { platformOf, shellAssignments } from './releases.js'
import { authorityDaemonUnit, etcdLaunchdPlist, etcdSystemdUnit } from './service-files.js'

export function installFiles(argv: readonly string[]): string {
  const [command, ...args] = argv
  const need = (n: number): string[] => {
    if (args.length !== n) throw new Error(`${command} takes ${n} argument${n === 1 ? '' : 's'}`)
    return args
  }
  switch (command) {
    case 'pins': {
      const [os, arch] = need(2) as [string, string]
      const platform = platformOf(os, arch)
      if (platform === null) throw new Error(`no fleet build for ${os} ${arch}`)
      return shellAssignments(platform)
    }
    case 'etcd-unit': {
      const [etcdBin, configFile] = need(2) as [string, string]
      return etcdSystemdUnit({ etcdBin, configFile })
    }
    case 'etcd-plist': {
      const [etcdBin, configFile, logFile] = need(3) as [string, string, string]
      return etcdLaunchdPlist({ etcdBin, configFile, logFile })
    }
    case 'authority-unit': {
      const [hobbyBin] = need(1) as [string]
      return authorityDaemonUnit({ hobbyBin })
    }
    default:
      throw new Error(`unknown command ${String(command)}: pins, etcd-unit, etcd-plist or authority-unit`)
  }
}

const invoked = process.argv[1] ?? ''
if (/install-files\.(ts|js)$/.test(invoked)) {
  try {
    process.stdout.write(installFiles(process.argv.slice(2)))
  } catch (err) {
    process.stderr.write(`install-files: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(2)
  }
}
