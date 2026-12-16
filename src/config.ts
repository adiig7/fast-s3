// Resolves the options from the environment and from the shared config files, like the AWS SDK does.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { RequestChecksumCalculation, ResponseChecksumValidation, S3ClientOptions } from './types.ts'

type Section = Record<string, string>

/** Parses the subset of INI used by AWS. Nested properties are returned as `parent.child`. */
export function parseIni (content: string): Map<string, Section> {
  const sections = new Map<string, Section>()
  let section: Section | undefined
  let parent = ''
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line[0] === '#' || line[0] === ';') continue
    const header = /^\[([^\]]+)\]/.exec(line)
    if (header !== null) {
      const name = header[1].trim().replace(/\s+/g, ' ').replace(/["']/g, '')
      section = sections.get(name) ?? Object.create(null) as Section
      sections.set(name, section)
      parent = ''
      continue
    }
    const eq = line.indexOf('=')
    if (eq === -1 || section === undefined) continue
    const key = line.slice(0, eq).trim().toLowerCase()
    const value = line.slice(eq + 1).replace(/\s[#;].*$/, '').trim()
    if (/^\s/.test(raw) && parent !== '') {
      section[`${parent}.${key}`] = value
    } else {
      section[key] = value
      parent = value === '' ? key : ''
    }
  }
  return sections
}

function readIni (path: string): Map<string, Section> {
  try {
    return parseIni(readFileSync(path, 'utf8'))
  } catch {
    return new Map()
  }
}

interface SharedConfig {
  profile: Section
  services: Section
}

function loadSharedConfig (env: NodeJS.ProcessEnv, profileName: string): SharedConfig {
  const config = readIni(env.AWS_CONFIG_FILE ?? join(homedir(), '.aws', 'config'))
  const credentials = readIni(env.AWS_SHARED_CREDENTIALS_FILE ?? join(homedir(), '.aws', 'credentials'))
  const profile = {
    ...credentials.get(profileName),
    ...(config.get(`profile ${profileName}`) ?? (profileName === 'default' ? config.get('default') : undefined))
  }
  const services = (profile.services !== undefined ? config.get(`services ${profile.services}`) : undefined) ?? {}
  return { profile, services }
}

export interface ResolvedConfig {
  region: string | undefined
  profile: string | undefined
  endpoint: string | undefined
  useFips: boolean
  useDualstack: boolean
  useArnRegion: boolean | undefined
  disableMultiregionAccessPoints: boolean
  disableS3ExpressSessionAuth: boolean
  requestChecksumCalculation: RequestChecksumCalculation
  responseChecksumValidation: ResponseChecksumValidation
  maxAttempts: number
  retryMode: 'standard' | 'adaptive'
  sigv4aSigningRegionSet: string[] | undefined
  userAgentAppId: string | undefined
}

export function resolveConfig (options: S3ClientOptions, env: NodeJS.ProcessEnv = process.env): ResolvedConfig {
  const profile = options.profile ?? env.AWS_PROFILE
  let loaded: SharedConfig | undefined
  const shared = (): SharedConfig => (loaded ??= loadSharedConfig(env, profile ?? 'default'))

  const string = (envName: string, iniName: string): string | undefined => {
    const value = env[envName]
    if (value !== undefined && value !== '') return value
    return shared().profile[iniName] || undefined
  }
  const boolean = (option: boolean | undefined, envName: string, iniName: string): boolean | undefined => {
    if (option !== undefined) return option
    const value = string(envName, iniName)
    if (value === undefined) return undefined
    if (value === 'true') return true
    if (value === 'false') return false
    throw new TypeError(`Cannot load ${envName} (${iniName}). Expected "true" or "false", got "${value}"`)
  }
  const oneOf = <T extends string>(option: T | undefined, envName: string, iniName: string, values: T[], transform: (s: string) => string): T => {
    const value = option ?? string(envName, iniName)
    if (value === undefined) return values[0]
    const normalized = transform(value) as T
    if (!values.includes(normalized)) throw new TypeError(`Cannot load ${envName} (${iniName}). Expected one of ${values.join(', ')}, got "${value}"`)
    return normalized
  }

  let region = options.region ?? string('AWS_REGION', 'region')
  let useFips = boolean(options.useFipsEndpoint, 'AWS_USE_FIPS_ENDPOINT', 'use_fips_endpoint') ?? false
  if (region !== undefined && (region.startsWith('fips-') || region.endsWith('-fips'))) {
    region = region === 'fips-aws-global' || region === 'aws-fips' ? 'us-east-1' : region.replace(/^fips-(dkr-|prod-)?|-fips$/g, '')
    useFips = true
  }

  let endpoint = options.endpoint?.toString() ?? env.AWS_ENDPOINT_URL_S3 ?? env.AWS_ENDPOINT_URL
  endpoint ||= shared().services['s3.endpoint_url'] ?? shared().profile.endpoint_url
  // There is no sensible default for AWS, but most S3-compatible services do not care
  if (region === undefined && endpoint !== undefined) region = 'us-east-1'

  const maxAttempts = options.maxAttempts ?? Number(string('AWS_MAX_ATTEMPTS', 'max_attempts') ?? 3)
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new TypeError('maxAttempts must be a positive integer')

  return {
    region,
    profile,
    endpoint: endpoint || undefined,
    useFips,
    useDualstack: boolean(options.useDualstackEndpoint, 'AWS_USE_DUALSTACK_ENDPOINT', 'use_dualstack_endpoint') ?? false,
    useArnRegion: boolean(options.useArnRegion, 'AWS_S3_USE_ARN_REGION', 's3_use_arn_region'),
    disableMultiregionAccessPoints: boolean(options.disableMultiregionAccessPoints, 'AWS_S3_DISABLE_MULTIREGION_ACCESS_POINTS', 's3_disable_multiregion_access_points') ?? false,
    disableS3ExpressSessionAuth: boolean(options.disableS3ExpressSessionAuth, 'AWS_S3_DISABLE_EXPRESS_SESSION_AUTH', 's3_disable_express_session_auth') ?? false,
    requestChecksumCalculation: oneOf(options.requestChecksumCalculation, 'AWS_REQUEST_CHECKSUM_CALCULATION', 'request_checksum_calculation', ['WHEN_SUPPORTED', 'WHEN_REQUIRED'], (s) => s.toUpperCase()),
    responseChecksumValidation: oneOf(options.responseChecksumValidation, 'AWS_RESPONSE_CHECKSUM_VALIDATION', 'response_checksum_validation', ['WHEN_SUPPORTED', 'WHEN_REQUIRED'], (s) => s.toUpperCase()),
    maxAttempts,
    retryMode: oneOf(options.retryMode, 'AWS_RETRY_MODE', 'retry_mode', ['standard', 'adaptive'], (s) => s.toLowerCase() === 'legacy' ? 'standard' : s.toLowerCase()),
    sigv4aSigningRegionSet: options.sigv4aSigningRegionSet ?? string('AWS_SIGV4A_SIGNING_REGION_SET', 'sigv4a_signing_region_set')?.split(',').map((s) => s.trim()),
    userAgentAppId: options.userAgentAppId ?? string('AWS_SDK_UA_APP_ID', 'sdk_ua_app_id')
  }
}
