import { describe, expect, it } from 'vitest'
import {
  desktopElectronBuilderArguments,
  desktopElectronBuilderEnvironment,
  parseDesktopPackageInvocation,
  desktopPackagedApplication,
  resolveDesktopPackageTarget,
  withoutWindowsSigningEnvironment,
} from '../scripts/package-target.ts'
import { join } from 'node:path'

describe('desktop package target', () => {
  it('selects matching runtime and electron-builder architectures', () => {
    expect(resolveDesktopPackageTarget('mac-arm64', 'darwin', 'arm64')).toMatchObject({
      platform: 'darwin', arch: 'arm64', builderPlatform: '--mac', builderArch: '--arm64',
    })
    expect(resolveDesktopPackageTarget('mac-x64', 'darwin', 'x64')).toMatchObject({
      platform: 'darwin', arch: 'x64', builderPlatform: '--mac', builderArch: '--x64',
    })
    expect(resolveDesktopPackageTarget('win-x64', 'win32', 'x64')).toMatchObject({
      platform: 'win32', arch: 'x64', builderPlatform: '--win', builderArch: '--x64',
    })
  })

  it('builds official Ubuntu AppImages by default', () => {
    const invocation = parseDesktopPackageInvocation([], 'linux', 'x64')
    expect(invocation.unsigned).toBe(false)
    expect(desktopElectronBuilderArguments(invocation.target, false)).toContain('--linux')
    expect(desktopElectronBuilderArguments(invocation.target, true)).toContain('--dir')
  })

  it('allows an Apple Silicon host to build the Intel target through Rosetta', () => {
    expect(resolveDesktopPackageTarget('mac-x64', 'darwin', 'arm64').arch).toBe('x64')
  })

  it('rejects unsupported targets and hosts before building', () => {
    expect(() => resolveDesktopPackageTarget('linux-ia32', 'linux', 'ia32')).toThrow(/unsupported target/u)
    expect(() => resolveDesktopPackageTarget('linux-x64', 'linux', 'arm64')).toThrow(/Linux x64/u)
    expect(() => resolveDesktopPackageTarget('win-x64', 'darwin', 'arm64')).toThrow(/Windows x64/u)
    expect(() => resolveDesktopPackageTarget('mac-arm64', 'darwin', 'x64')).toThrow(/Apple Silicon/u)
    expect(() => resolveDesktopPackageTarget('mac-arm64', 'linux', 'arm64')).toThrow(/macOS/u)
    expect(() => resolveDesktopPackageTarget('mac-x64', 'darwin', 'ppc64')).toThrow(/Rosetta/u)
  })

  it('parses installer and unpacked-directory invocations', () => {
    expect(parseDesktopPackageInvocation(['mac-arm64'], 'darwin', 'arm64').directory).toBe(false)
    expect(parseDesktopPackageInvocation(['mac-arm64', '--dir'], 'darwin', 'arm64').directory).toBe(true)
    expect(parseDesktopPackageInvocation([], 'darwin', 'arm64').target.name).toBe('mac-arm64')
    expect(parseDesktopPackageInvocation(['--prepare-only'], 'darwin', 'arm64').prepareOnly).toBe(true)
    expect(parseDesktopPackageInvocation(['--check'], 'darwin', 'arm64').check).toBe(true)
    expect(parseDesktopPackageInvocation(['win-x64', '--check', '--unsigned'], 'win32', 'x64')).toMatchObject({ check: true, unsigned: true })
    expect(() => parseDesktopPackageInvocation(['mac-arm64', 'mac-x64'], 'darwin', 'arm64'))
      .toThrow(/at most one target/u)
  })

  it('parses a build version, including the separator a pnpm run script forwards', () => {
    expect(parseDesktopPackageInvocation(['mac-arm64'], 'darwin', 'arm64').requestedBuildVersion).toBeUndefined()
    expect(parseDesktopPackageInvocation(['mac-arm64', '--build-version', '0.1.6-alpha.2.20260921.1'], 'darwin', 'arm64')
      .requestedBuildVersion).toBe('0.1.6-alpha.2.20260921.1')
    expect(parseDesktopPackageInvocation(['mac-arm64', '--build-version', 'auto'], 'darwin', 'arm64')
      .requestedBuildVersion).toBe('auto')
    // A run script's preset arguments come first, so pnpm forwards the separator after the target.
    expect(parseDesktopPackageInvocation(['mac-arm64', '--', '--build-version', 'auto'], 'darwin', 'arm64'))
      .toMatchObject({ requestedBuildVersion: 'auto', target: { name: 'mac-arm64' } })
    expect(parseDesktopPackageInvocation(['--', '--check'], 'darwin', 'arm64').check).toBe(true)
    expect(() => parseDesktopPackageInvocation(['mac-arm64', '--build-version', '  '], 'darwin', 'arm64'))
      .toThrow(/--build-version requires a value/u)
  })

  it('never lets electron-builder publish; the release workflow uploads the verified files', () => {
    const target = resolveDesktopPackageTarget('mac-arm64', 'darwin', 'arm64')
    expect(desktopElectronBuilderArguments(target, false)).toEqual([
      'exec',
      'electron-builder',
      '--config',
      'electron-builder.config.mjs',
      '--mac',
      '--arm64',
      '--publish',
      'never',
    ])
    expect(desktopElectronBuilderArguments(target, true)).toContain('--dir')
  })

  it('accepts unsigned Windows and macOS artifacts and rejects Linux or preparation-only use', () => {
    expect(parseDesktopPackageInvocation(['win-x64', '--unsigned'], 'win32', 'x64').unsigned).toBe(true)
    expect(parseDesktopPackageInvocation(['win-x64'], 'win32', 'x64').unsigned).toBe(false)
    expect(parseDesktopPackageInvocation(['--unsigned', '--dir'], 'win32', 'x64')).toMatchObject({
      unsigned: true, directory: true,
    })
    expect(parseDesktopPackageInvocation(['mac-arm64', '--unsigned'], 'darwin', 'arm64')).toMatchObject({
      unsigned: true, target: { name: 'mac-arm64' },
    })
    expect(parseDesktopPackageInvocation(['mac-x64', '--unsigned', '--build-version', '0.1.0'], 'darwin', 'x64')).toMatchObject({
      unsigned: true, target: { name: 'mac-x64' }, requestedBuildVersion: '0.1.0',
    })
    expect(() => parseDesktopPackageInvocation(['linux-x64', '--unsigned'], 'linux', 'x64'))
      .toThrow(/requires win-x64, mac-arm64, or mac-x64/u)
    expect(() => parseDesktopPackageInvocation(['--unsigned', '--prepare-only'], 'win32', 'x64'))
      .toThrow(/cannot use --prepare-only/u)
    expect(() => parseDesktopPackageInvocation(['mac-arm64', '--unsigned', '--prepare-only'], 'darwin', 'arm64'))
      .toThrow(/cannot use --prepare-only/u)
  })

  it('locates the unpacked application each target leaves beside its installers', () => {
    const root = join('out', 'artifacts')
    expect(desktopPackagedApplication(resolveDesktopPackageTarget('mac-arm64', 'darwin', 'arm64'), root)).toEqual({
      application: join(root, 'mac-arm64', 'HalluCodex.app', 'Contents'),
      resources: join(root, 'mac-arm64', 'HalluCodex.app', 'Contents', 'Resources'),
      executable: join(root, 'mac-arm64', 'HalluCodex.app', 'Contents', 'MacOS', 'HalluCodex'),
    })
    expect(desktopPackagedApplication(resolveDesktopPackageTarget('mac-x64', 'darwin', 'x64'), root).resources)
      .toBe(join(root, 'mac', 'HalluCodex.app', 'Contents', 'Resources'))
    expect(desktopPackagedApplication(resolveDesktopPackageTarget('win-x64', 'win32', 'x64'), root)).toEqual({
      application: join(root, 'win-unpacked'),
      resources: join(root, 'win-unpacked', 'resources'),
      executable: join(root, 'win-unpacked', 'HalluCodex.exe'),
    })
    expect(desktopPackagedApplication(resolveDesktopPackageTarget('linux-x64', 'linux', 'x64'), root).executable)
      .toBe(join(root, 'linux-unpacked', 'hallucodex'))
    expect(desktopPackagedApplication(resolveDesktopPackageTarget('linux-arm64', 'linux', 'arm64'), root).resources)
      .toBe(join(root, 'linux-arm64-unpacked', 'resources'))
  })

  it('removes ambient certificate inputs for unsigned builds and overrides an inherited signing mode', () => {
    const environment = {
      DSH_DESKTOP_APP_ID: 'com.example.desktop',
      DSH_DESKTOP_WINDOWS_TOKEN_PIN: 'token-secret',
      CSC_LINK: 'private.pfx',
      CSC_KEY_PASSWORD: 'secret',
      WIN_CSC_LINK: 'windows.pfx',
      CSC_IDENTITY_AUTO_DISCOVERY: 'true',
      APPLE_API_KEY: 'private.p8',
      APPLE_APP_SPECIFIC_PASSWORD: 'apple-secret',
      DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'Example Company (TEAMID1234)',
      DSH_DESKTOP_MACOS_TEAM_ID: 'TEAMID1234',
      DSH_DESKTOP_MACOS_PACK_CONCURRENCY: '2',
      DSH_DESKTOP_UNSIGNED: '1',
    }
    expect(desktopElectronBuilderEnvironment(environment, true)).toEqual({
      DSH_DESKTOP_APP_ID: 'com.example.desktop',
      DSH_DESKTOP_MACOS_PACK_CONCURRENCY: '2',
      CSC_IDENTITY_AUTO_DISCOVERY: 'false',
      DSH_DESKTOP_UNSIGNED: '1',
    })
    expect(desktopElectronBuilderEnvironment(environment, false)).toEqual({ ...environment, DSH_DESKTOP_UNSIGNED: '0' })
  })

  it.each([false, true])('pins the Windows archive filter for the NSIS decoder (unsigned: %s)', (unsigned) => {
    expect(desktopElectronBuilderEnvironment({
      DSH_DESKTOP_TARGET_PLATFORM: 'win32', ELECTRON_BUILDER_7Z_FILTER: 'ARM64',
    }, unsigned).ELECTRON_BUILDER_7Z_FILTER).toBe('BCJ')
    expect(desktopElectronBuilderEnvironment({
      DSH_DESKTOP_TARGET_PLATFORM: 'darwin', ELECTRON_BUILDER_7Z_FILTER: 'ARM',
    }, unsigned).ELECTRON_BUILDER_7Z_FILTER).toBe('ARM')
  })

  it('keeps Windows signing fields out of build and runtime preparation subprocesses', () => {
    expect(withoutWindowsSigningEnvironment({
      DSH_DESKTOP_WINDOWS_CER_FILE: 'C:\\release\\server.cer',
      DSH_DESKTOP_WINDOWS_TOKEN_PIN: 'token-secret',
      DSH_DESKTOP_WINDOWS_KEY_CONTAINER: 'container',
      DSH_DESKTOP_WINDOWS_SIGNTOOL: 'C:\\tools\\signtool.exe',
      DSH_DESKTOP_APP_ID: 'com.example.desktop',
    })).toEqual({ DSH_DESKTOP_APP_ID: 'com.example.desktop' })
  })
})

describe('Linux native packaging', () => {
  it.each(['x64', 'arm64'] as const)('selects the matching Linux %s payload without cross-execution', (arch) => {
    const name = `linux-${arch}`
    const target = resolveDesktopPackageTarget(name, 'linux', arch)
    expect(target).toMatchObject({ name, platform: 'linux', arch, builderPlatform: '--linux', builderArch: `--${arch}` })
    expect(desktopElectronBuilderArguments(target, false)).toEqual([
      'exec', 'electron-builder', '--config', 'electron-builder.config.mjs', '--linux', `--${arch}`, '--publish', 'never',
    ])
    expect(parseDesktopPackageInvocation([], 'linux', arch).target).toEqual(target)
    expect(() => resolveDesktopPackageTarget(name, 'darwin', arch)).toThrow(/Linux/u)
    expect(() => resolveDesktopPackageTarget(name, 'linux', arch === 'x64' ? 'arm64' : 'x64')).toThrow(/Linux/u)
  })
})

it('restricts development AppImage packaging to Linux', () => {
  expect(parseDesktopPackageInvocation(['linux-x64', '--development-appimage'], 'linux', 'x64').developmentAppImage).toBe(true)
  expect(parseDesktopPackageInvocation(['linux-x64'], 'linux', 'x64').developmentAppImage).toBe(false)
  expect(() => parseDesktopPackageInvocation(['win-x64', '--development-appimage'], 'win32', 'x64')).toThrow(/requires Linux/u)
})
