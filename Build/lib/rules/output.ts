import path from 'node:path';
import picocolors from 'picocolors';
import type { Artifact, HashBannerMetadata, RuleIR } from 'split-tunnel';
import { adGuardHome } from 'split-tunnel/adguardhome';
import type { AdGuardBannerMetadata } from 'split-tunnel/adguardhome';
import {
  compareAndWriteFile as splitTunnelCompareAndWriteFile,
  writeFile as splitTunnelWriteFile,
  writeFileLines as splitTunnelWriteFileLines
} from 'split-tunnel/fs';
import type { WriteFileResult } from 'split-tunnel/fs';
import { mihomo } from 'split-tunnel/mihomo';

import { SpanCategory } from '../../trace';
import type { Span } from '../../trace';
import { OUTPUT_CLASH_DIR } from '../../constants/dir';

const ADGUARD_BANNER_DEFAULTS = {
  expires: '6 hours',
  license: 'https://github.com/SukkaW/Surge/blob/master/LICENSE',
  homepage: 'https://github.com/SukkaW/Surge'
} as const;

export function isClashOutputPath(filePath: string): boolean {
  const relative = path.relative(OUTPUT_CLASH_DIR, filePath);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function isAllowedOutputPath(filePath: string): boolean {
  // Root-level files are the generated HTML/headers/README; the only rule directory kept is Clash.
  return isClashOutputPath(filePath) || path.dirname(path.resolve(filePath)) === path.dirname(OUTPUT_CLASH_DIR);
}

export function writeArtifact(span: Span, filePath: string, artifact: Artifact): Promise<WriteFileResult> {
  if (!isAllowedOutputPath(filePath) || artifact.content === null) {
    return Promise.resolve({ filePath, status: 'skipped' });
  }
  return span.traceChildAsync('writing ' + filePath, async (fileSpan) => {
    const result = await splitTunnelWriteFile(filePath, artifact);
    if (result.status === 'unchanged') {
      fileSpan.setCategory(SpanCategory.FsRead);
    } else if (result.status === 'created' || result.status === 'updated') {
      fileSpan.setCategory(SpanCategory.FsWrite);
    }
    return result;
  });
}

function logWriteResult(result: WriteFileResult): void {
  if (result.status === 'created') {
    console.log(`${result.filePath} does not exists, writing...`);
  } else if (result.status === 'unchanged') {
    console.log(picocolors.gray(picocolors.dim(`same content, bail out writing: ${result.filePath}`)));
  }
}

export function logWriteResults(results: readonly WriteFileResult[]): void {
  for (let i = 0, len = results.length; i < len; i++) {
    logWriteResult(results[i]);
  }
}

export async function compareAndWriteFile(span: Span, lines: readonly string[], filePath: string): Promise<void> {
  if (!isAllowedOutputPath(filePath)) {
    return;
  }
  const result = await span.traceChildAsync('writing ' + filePath, async (fileSpan) => {
    const res = await splitTunnelCompareAndWriteFile(filePath, lines);
    fileSpan.setCategory(res.status === 'unchanged' ? SpanCategory.FsRead : SpanCategory.FsWrite);
    return res;
  });
  logWriteResult(result);
}

export function writeFileLines(span: Span, lines: readonly string[], filePath: string): Promise<void> {
  if (!isAllowedOutputPath(filePath)) {
    return Promise.resolve();
  }
  return span.traceChildAsync(
    'writing ' + filePath,
    () => splitTunnelWriteFileLines(filePath, lines),
    SpanCategory.FsWrite
  );
}

function materializeMetadata(metadata: HashBannerMetadata): HashBannerMetadata {
  return {
    title: metadata.title,
    description: metadata.description,
    dataSources: metadata.dataSources ? Array.from(metadata.dataSources) : undefined,
    date: metadata.date ?? new Date()
  };
}

const BANNER_BOUNDARY = '#########################################';
const BANNER_FOOTER = '################## EOF ##################';

export function toMihomoRuleProvider(artifact: Artifact): Artifact {
  if (artifact.content === null) {
    return artifact;
  }

  const lines = artifact.content.split('\n');
  let bodyStart = 0;
  if (lines[0] === BANNER_BOUNDARY) {
    bodyStart = lines.indexOf(BANNER_BOUNDARY, 1) + 1;
  }
  let bodyEnd = lines.length;
  while (bodyEnd > bodyStart && (lines[bodyEnd - 1] === '' || lines[bodyEnd - 1] === BANNER_FOOTER)) {
    bodyEnd -= 1;
  }

  const payloadLines = bodyEnd === bodyStart
    ? ['payload: []']
    : ['payload:', ...lines.slice(bodyStart, bodyEnd).map(line => `  - ${JSON.stringify(line)}`)];

  return {
    ...artifact,
    content: [...lines.slice(0, bodyStart), ...payloadLines, ...lines.slice(bodyEnd)].join('\n')
  };
}

export type DomainsetLogicalPath = `domainset/${string}`;
export type NonIpLogicalPath = `non_ip/${string}`;
export type IpLogicalPath = `ip/${string}`;
export type LogicalPath = DomainsetLogicalPath | NonIpLogicalPath | IpLogicalPath;

export interface NonIpOutputOptions {
  readonly mitmModule?: string | null
}

export interface IpOutputOptions {
  readonly preset?: 'ipcidr' | 'classical'
}

export interface ThreeTargetPaths {
  readonly mihomo: string
}

export type FiveTargetPaths = ThreeTargetPaths;
export type NonIpTargetPaths = ThreeTargetPaths;

export interface OutputDestination<TPaths> {
  readonly paths: TPaths,
  write(ir: RuleIR, metadata: HashBannerMetadata): Promise<WriteFileResult[]>
}

export interface OutputResolver {
  (logicalPath: DomainsetLogicalPath): OutputDestination<ThreeTargetPaths>,
  (logicalPath: NonIpLogicalPath, options?: NonIpOutputOptions): OutputDestination<NonIpTargetPaths>,
  (logicalPath: IpLogicalPath, options: { readonly preset: 'ipcidr' | 'classical' }): OutputDestination<ThreeTargetPaths>,
  (logicalPath: IpLogicalPath): OutputDestination<FiveTargetPaths>
}

export function output(span: Span, baseDir?: string): OutputResolver {
  const clashDir = baseDir ? path.join(baseDir, 'Clash') : OUTPUT_CLASH_DIR;

  function resolve(logicalPath: DomainsetLogicalPath): OutputDestination<ThreeTargetPaths>;
  function resolve(logicalPath: NonIpLogicalPath, options?: NonIpOutputOptions): OutputDestination<NonIpTargetPaths>;
  function resolve(logicalPath: IpLogicalPath, options: { readonly preset: 'ipcidr' | 'classical' }): OutputDestination<ThreeTargetPaths>;
  function resolve(logicalPath: IpLogicalPath): OutputDestination<FiveTargetPaths>;
  function resolve(
    logicalPath: LogicalPath,
    options?: NonIpOutputOptions | IpOutputOptions
  ): OutputDestination<ThreeTargetPaths> {
    if (logicalPath.startsWith('domainset/')) {
      const paths: ThreeTargetPaths = {
        mihomo: path.join(clashDir, `${logicalPath}.yaml`)
      };
      return {
        paths,
        write(ir: RuleIR, metadata: HashBannerMetadata): Promise<WriteFileResult[]> {
          return span.traceChildAsync('RuleOutput#' + logicalPath, async (childSpan) => {
            const meta = materializeMetadata(metadata);
            const results = [await writeArtifact(childSpan, paths.mihomo, childSpan.traceChildSync('emit mihomo/ruleProvider', () => toMihomoRuleProvider(mihomo.classical(ir, meta)), SpanCategory.Compute))];
            logWriteResults(results);
            return results;
          });
        }
      };
    }

    if (options && 'preset' in options && options.preset && logicalPath.startsWith('ip/')) {
      const paths: ThreeTargetPaths = {
        mihomo: path.join(clashDir, `${logicalPath}.yaml`)
      };
      return {
        paths,
        write(ir: RuleIR, metadata: HashBannerMetadata): Promise<WriteFileResult[]> {
          return span.traceChildAsync('RuleOutput#' + logicalPath, async (childSpan) => {
            const meta = materializeMetadata(metadata);
            const mihomoArtifact = childSpan.traceChildSync('emit mihomo/ruleProvider', () => toMihomoRuleProvider(mihomo.classical(ir, meta)), SpanCategory.Compute);
            const results = [await writeArtifact(childSpan, paths.mihomo, mihomoArtifact)];
            logWriteResults(results);
            return results;
          });
        }
      };
    }

    const paths: NonIpTargetPaths = {
      mihomo: path.join(clashDir, `${logicalPath}.yaml`)
    };

    return {
      paths,
      write(ir: RuleIR, metadata: HashBannerMetadata): Promise<WriteFileResult[]> {
        return span.traceChildAsync('RuleOutput#' + logicalPath, async (childSpan) => {
          const meta = materializeMetadata(metadata);
          const results = [await writeArtifact(childSpan, paths.mihomo, childSpan.traceChildSync('emit mihomo/ruleProvider', () => toMihomoRuleProvider(mihomo.classical(ir, meta)), SpanCategory.Compute))];
          logWriteResults(results);
          return results;
        });
      }
    };
  }

  return resolve;
}

export function writeAdGuardHome(
  span: Span,
  id: string,
  outputDir: string,
  ir: RuleIR,
  metadata: AdGuardBannerMetadata
): Promise<WriteFileResult> {
  return span.traceChildAsync('RuleOutput#' + id, async (childSpan) => {
    const result = await writeArtifact(
      childSpan,
      path.join(outputDir, `${id}.txt`),
      childSpan.traceChildSync('emit adguardhome/filter', () => adGuardHome.filter(ir, { ...ADGUARD_BANNER_DEFAULTS, ...metadata }), SpanCategory.Compute)
    );
    logWriteResult(result);
    return result;
  });
}
