import type {
  AppConfig,
  CommandFormat,
  ExternalPushRequest,
  ExternalPushResult,
  ExternalPushTarget,
  ExternalTestResult
} from '../../shared/types';
import { pushToAbdm, testAbdmConnection } from './abdm';
import { pushToAria2, testAria2Connection } from './aria2';
import { buildBitCometLink, pushToBitComet, testBitCometConnection } from './bitcomet';
import { generateAria2cCommand, generateCurlCommand } from './command-gen';
import { pushToIdm, testIdmConfig } from './idm';

export * from './abdm';
export * from './aria2';
export * from './bitcomet';
export * from './command-gen';
export * from './idm';

function pickAria2Server(servers: AppConfig['external']['aria2']) {
  return servers.find((server) => server.isDefault) ?? servers[0] ?? null;
}

export async function pushToExternal(
  config: AppConfig['external'],
  req: ExternalPushRequest,
  timeoutMs?: number
): Promise<ExternalPushResult> {
  switch (req.target) {
    case 'aria2': {
      const server = pickAria2Server(config.aria2);
      if (!server) {
        return { ok: false, message: '未配置 Aria2 服务器' };
      }
      return pushToAria2(server, req, timeoutMs);
    }
    case 'abdm':
      return pushToAbdm(config.abdm, req, timeoutMs);
    case 'bitcomet':
      return pushToBitComet(config.bitcomet, req, timeoutMs);
    case 'idm':
      return pushToIdm(config.idm, req);
    default: {
      const exhaustive: never = req.target;
      return { ok: false, message: `不支持的外部下载器：${String(exhaustive)}` };
    }
  }
}

export async function testExternalTarget(
  config: AppConfig['external'],
  target: ExternalPushTarget,
  override?: Partial<AppConfig['external']>,
  timeoutMs?: number
): Promise<ExternalTestResult> {
  switch (target) {
    case 'aria2': {
      const server = pickAria2Server(override?.aria2 ?? config.aria2);
      if (!server) {
        return { ok: false, message: '未配置 Aria2 服务器' };
      }
      return testAria2Connection(server, timeoutMs);
    }
    case 'abdm':
      return testAbdmConnection(
        override?.abdm ? { ...config.abdm, ...override.abdm } : config.abdm,
        timeoutMs
      );
    case 'bitcomet':
      return testBitCometConnection(
        override?.bitcomet ? { ...config.bitcomet, ...override.bitcomet } : config.bitcomet,
        timeoutMs
      );
    case 'idm':
      return testIdmConfig(override?.idm ? { ...config.idm, ...override.idm } : config.idm);
    default: {
      const exhaustive: never = target;
      return { ok: false, message: `不支持的外部下载器：${String(exhaustive)}` };
    }
  }
}

export function generateDownloadCommand(
  format: CommandFormat,
  url: string,
  filename: string,
  headers?: Record<string, string>
): string {
  switch (format) {
    case 'curl':
      return generateCurlCommand(url, filename, headers);
    case 'aria2c':
      return generateAria2cCommand(url, filename, headers);
    case 'bitcomet':
      return buildBitCometLink(url, filename, headers);
    default: {
      const exhaustive: never = format;
      throw new Error(`不支持的命令格式：${String(exhaustive)}`);
    }
  }
}

export class ExternalPusher {
  push(
    config: AppConfig['external'],
    req: ExternalPushRequest,
    timeoutMs?: number
  ): Promise<ExternalPushResult> {
    return pushToExternal(config, req, timeoutMs);
  }

  test(
    config: AppConfig['external'],
    target: ExternalPushTarget,
    override?: Partial<AppConfig['external']>,
    timeoutMs?: number
  ): Promise<ExternalTestResult> {
    return testExternalTarget(config, target, override, timeoutMs);
  }

  generateCommand(
    format: CommandFormat,
    url: string,
    filename: string,
    headers?: Record<string, string>
  ): string {
    return generateDownloadCommand(format, url, filename, headers);
  }
}
