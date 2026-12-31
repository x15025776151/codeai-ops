import { ARCHIVE_MEMBER_SEPARATOR, shellQuote } from './logGuard.js';

export type SingleCompressedFormat = 'gz' | 'bz2' | 'xz';
export type ArchiveFormat = 'zip' | 'tar.gz' | 'tar.bz2' | 'tar.xz';
export type LogFormat = 'plain' | SingleCompressedFormat | ArchiveFormat;

export const MAX_TAIL_COMPRESSED_BYTES = 50 * 1024 * 1024;
export const MAX_GREP_COMPRESSED_BYTES = 200 * 1024 * 1024;
export const MAX_TAIL_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
export const MAX_GREP_DECOMPRESSED_BYTES = 128 * 1024 * 1024;

export const COMPRESSED_LOG_FORMATS_LABEL = '.gz, .zip, .tar.gz, .tgz, .bz2, .xz';

const EXTENSION_MAP: ReadonlyArray<readonly [string, Exclude<LogFormat, 'plain'>]> = [
  ['.tar.gz', 'tar.gz'],
  ['.tgz', 'tar.gz'],
  ['.tar.bz2', 'tar.bz2'],
  ['.tbz2', 'tar.bz2'],
  ['.tar.xz', 'tar.xz'],
  ['.txz', 'tar.xz'],
  ['.zip', 'zip'],
  ['.gz', 'gz'],
  ['.bz2', 'bz2'],
  ['.xz', 'xz'],
];

/** 按文件路径后缀判定压缩格式（大小写不敏感）；复合后缀 .tar.* 优先于单后缀。 */
export function detectLogFormat(filePath: string): LogFormat {
  const lower = filePath.toLowerCase();
  for (const [ext, format] of EXTENSION_MAP) {
    if (lower.endsWith(ext)) return format;
  }
  return 'plain';
}

export function isArchiveFormat(format: LogFormat): format is ArchiveFormat {
  return format === 'zip' || format === 'tar.gz' || format === 'tar.bz2' || format === 'tar.xz';
}

export function isCompressedFormat(format: LogFormat): format is Exclude<LogFormat, 'plain'> {
  return format !== 'plain';
}

export type CompressedReadOptions = {
  format: Exclude<LogFormat, 'plain'>;
  mode: 'tail' | 'grep';
  /** tail 最大字节数（例如 SSH 8192，容器 32768）。 */
  tailBytes: number;
  /** tail 最大行数（0 表示仅按字节裁剪，例如 SSH tail -c 8192；容器为 200）。 */
  tailLines: number;
  /** grep 关键字的 shell 表达式（如 "'ERROR'" 或 '"$2"'），仅 mode='grep' 时必填。 */
  grepPatternExpr?: string;
  /** 显式归档成员的 shell 表达式（如 "'app.log'" 或 '"$2"' / '"$3"'）。 */
  memberExpr?: string;
  /** 保存原始展示路径的 shell 变量名（如 'f' 或 'p'），用于拼装 <display>::<member>。 */
  displayVar: string;
  /** 多文件归档列举上限（SSH 80，容器 50）。 */
  listLimit: number;
  /** 多文件归档列表首行文案/标记（由单引号安全传入）。 */
  listHeader: string;
  /** 可选覆盖上限（主要用于单测边界校验）。 */
  maxCompressedBytes?: number;
  maxDecompressedBytes?: number;
};

/**
 * 固定只读 Python3 流式读取器（零落盘、不拼接用户输入，所有动态参数均经 sys.argv 传入）。
 * argv: [1]=filePath [2]=format [3]=mode [4]=maxBytes [5]=tailBytes [6]=tailLines
 *       [7]=displayPath [8]=listLimit [9]=listHeader [10]=member [11]=pattern
 */
const PYTHON_READER = [
  'import re,sys',
  'p,fmt,mode,lim,tb,tl,disp,llim,lh,mem,pat=sys.argv[1:12]',
  'lim,tb,tl,llim=int(lim),int(tb),int(tl),int(llim)',
  'ok_re=re.compile(r"^(?:\\./)?[A-Za-z0-9_.][A-Za-z0-9_./:@+-]*$")',
  'def safe(n):',
  ' if not n or len(n)>512 or n.startswith(("/","-")) or n.endswith("/") or "//" in n or "::" in n or not ok_re.match(n):return False',
  ' s=n[2:] if n.startswith("./") else n',
  ' return bool(s) and all(x and x not in (".","..") for x in s.split("/"))',
  'def fail(m,c=3):sys.stderr.write(m+"\\n");sys.exit(c)',
  'def do_tail(st):',
  ' tot=0;buf=b"";keep=tb+1',
  ' while True:',
  '  ch=st.read(65536)',
  '  if not ch:break',
  '  tot+=len(ch)',
  '  if tot>lim:fail(f"decompressed log exceeds {max(1,lim//1048576)}MB limit for tail ({tot} bytes); use grep with a keyword instead")',
  '  buf=(buf+ch)[-keep:]',
  ' if tl>0:',
  '  ls=buf.splitlines(True)',
  '  out=b"".join(ls[-tl:])[-tb:]',
  ' else:out=buf[-tb:]',
  ' sys.stdout.buffer.write(out)',
  'def do_grep(st):',
  ' nd=pat.encode("utf-8").lower();tot=0;ln=0;mc=0;rem=b"";wb=sys.stdout.buffer.write',
  ' while tot<lim and mc<50:',
  '  ch=st.read(min(65536,lim-tot))',
  '  if not ch:break',
  '  tot+=len(ch);data=rem+ch;parts=data.split(b"\\n");rem=parts.pop()',
  '  if len(rem)>1048576:rem=rem[-1048576:]',
  '  for line in parts:',
  '   ln+=1',
  '   if nd in line.lower():',
  '    wb(f"{ln}:".encode()+line+b"\\n");mc+=1',
  '    if mc>=50:return',
  ' if rem and mc<50:',
  '  ln+=1',
  '  if nd in rem.lower():wb(f"{ln}:".encode()+rem+b"\\n")',
  'def run(st):(do_tail if mode=="tail" else do_grep)(st)',
  'def emit_list(names):',
  ' sys.stdout.write(lh+"\\n")',
  ' for n in sorted(set(names))[:llim]:sys.stdout.write(f"{disp}::{n}\\n")',
  'try:',
  ' if fmt=="gz":',
  '  import gzip',
  '  with gzip.open(p,"rb") as s:run(s)',
  ' elif fmt=="bz2":',
  '  import bz2',
  '  with bz2.open(p,"rb") as s:run(s)',
  ' elif fmt=="xz":',
  '  import lzma',
  '  with lzma.open(p,"rb") as s:run(s)',
  ' elif fmt=="zip":',
  '  import zipfile',
  '  with zipfile.ZipFile(p,"r") as z:',
  '   if mem:',
  '    try:info=z.getinfo(mem)',
  '    except KeyError:fail(f"archive member not found: {disp}::{mem}")',
  '    if info.is_dir():fail(f"archive member is a directory: {disp}::{mem}")',
  '    if info.flag_bits&1:fail(f"encrypted zip archive is not supported: {disp}")',
  '    with z.open(info,"r") as s:run(s)',
  '   else:',
  '    fs=[i for i in z.infolist() if not i.is_dir() and safe(i.filename)]',
  '    if not fs:fail(f"archive contains no regular files: {disp}")',
  '    if len(fs)==1:',
  '     if fs[0].flag_bits&1:fail(f"encrypted zip archive is not supported: {disp}")',
  '     with z.open(fs[0],"r") as s:run(s)',
  '    else:emit_list([i.filename for i in fs])',
  ' elif fmt.startswith("tar."):',
  '  import tarfile',
  '  tm={"tar.gz":"r:gz","tar.bz2":"r:bz2","tar.xz":"r:xz"}[fmt]',
  '  with tarfile.open(p,tm) as tf:',
  '   if mem:',
  '    hit=None',
  '    for ti in tf:',
  '     if ti.name==mem:hit=ti;break',
  '    if hit is None:fail(f"archive member not found: {disp}::{mem}")',
  '    if not hit.isfile():fail(f"archive member is not a regular file: {disp}::{mem}")',
  '    s=tf.extractfile(hit)',
  '    if s is None:fail(f"cannot read archive member: {disp}::{mem}")',
  '    with s:run(s)',
  '   else:',
  '    fs=[ti for ti in tf if ti.isfile() and safe(ti.name)]',
  '    if not fs:fail(f"archive contains no regular files: {disp}")',
  '    if len(fs)==1:',
  '     s=tf.extractfile(fs[0])',
  '     if s is None:fail(f"cannot read archive member: {disp}::{fs[0].name}")',
  '     with s:run(s)',
  '    else:emit_list([ti.name for ti in fs])',
  'except BrokenPipeError:sys.exit(0)',
  'except SystemExit:raise',
  'except Exception as e:fail(f"cannot read compressed log {disp}: {e}")',
].join('\n');

const SAFE_MEMBER_AWK = `awk 'length($0)>0 && length($0)<=512 && !/\\/$/ && !/^\\// && !/^-/ && !/\\/\\// && !/::/ && !/(^|\\/)\\.\\.(\\/|$)/ && !/^\\.$/ && !/^\\.\\/$/ && !/\\/\\.(\\/|$)/ && /^(\\.\\/)?[A-Za-z0-9_.][A-Za-z0-9_.:\\/@+-]*$/'`;

function quoteStaticScript(script: string): string {
  if (script.includes("'")) throw new Error('Static script must not contain single quotes');
  return `'${script}'`;
}

function formatMb(bytes: number): number {
  return Math.max(1, Math.round(bytes / (1024 * 1024)));
}

function sizeGuardSnippet(maxCompressedBytes: number, displayVar: string, mode: 'tail' | 'grep'): string {
  const hint = mode === 'tail'
    ? 'Use grep with a specific keyword or inspect a smaller archive'
    : 'Inspect a smaller archive';
  const msg = `compressed log file exceeds ${formatMb(maxCompressedBytes)}MB limit (\${_sz} bytes): $${displayVar}. ${hint}`;
  return `_sz=$(stat -c %s -- "$r" 2>/dev/null || stat -f %z -- "$r" 2>/dev/null || wc -c < "$r" | tr -d '[:space:]'); if [ -n "$_sz" ] && [ "$_sz" -gt ${maxCompressedBytes} ] 2>/dev/null; then printf '%s\\n' "${msg}" >&2; exit 3; fi;`;
}

function singleCliDecompressor(format: SingleCompressedFormat): string {
  switch (format) {
    case 'gz':
      return `if command -v gzip >/dev/null 2>&1; then _dec() { gzip -dc "$r"; }; elif command -v zcat >/dev/null 2>&1; then _dec() { zcat "$r"; }; else echo 'cannot read .gz log: gzip/zcat/python3 not found' >&2; exit 127; fi;`;
    case 'bz2':
      return `if command -v bzip2 >/dev/null 2>&1; then _dec() { bzip2 -dc "$r"; }; elif command -v bzcat >/dev/null 2>&1; then _dec() { bzcat "$r"; }; else echo 'cannot read .bz2 log: bzip2/bzcat/python3 not found' >&2; exit 127; fi;`;
    case 'xz':
      return `if command -v xz >/dev/null 2>&1; then _dec() { xz -dc "$r"; }; elif command -v xzcat >/dev/null 2>&1; then _dec() { xzcat "$r"; }; else echo 'cannot read .xz log: xz/xzcat/python3 not found' >&2; exit 127; fi;`;
  }
}

function archiveCliSetup(format: ArchiveFormat, memberExpr: string | undefined, displayVar: string, listLimit: number, listHeader: string): string {
  const quotedHeader = shellQuote(listHeader);
  if (format === 'zip') {
    const check = `command -v unzip >/dev/null 2>&1 || { echo 'cannot read .zip log: neither python3 nor unzip is installed' >&2; exit 127; }; unzip -l "$r" </dev/null >/dev/null || exit 3;`;
    const listFn = `if unzip -Z1 "$r" </dev/null >/dev/null 2>&1; then _raw_list() { unzip -Z1 "$r" </dev/null; }; else _raw_list() { unzip -l "$r" </dev/null | awk 'BEGIN{s=0} /^---/{s=!s; next} s && NF>=4{sub(/^ *[^ ]+ +[^ ]+ +[^ ]+ +/,""); print}'; }; fi;`;
    const extractFn = `_dec() { unzip -p "$r" "$_m" </dev/null; };`;
    return `${check} ${listFn} ${resolveArchiveMemberCli(memberExpr, displayVar, listLimit, quotedHeader)} ${extractFn}`;
  }
  const flag = format === 'tar.gz' ? 'z' : format === 'tar.bz2' ? 'j' : 'J';
  const check = `command -v tar >/dev/null 2>&1 || { echo 'cannot read .${format} log: neither python3 nor tar is installed' >&2; exit 127; };`;
  const listFn = `_raw_list() { tar -t${flag}f "$r"; };`;
  const extractFn = `_dec() { tar -xO${flag}f "$r" "$_m"; };`;
  return `${check} ${listFn} ${resolveArchiveMemberCli(memberExpr, displayVar, listLimit, quotedHeader)} ${extractFn}`;
}

function resolveArchiveMemberCli(memberExpr: string | undefined, displayVar: string, listLimit: number, quotedHeader: string): string {
  if (memberExpr) {
    return `_m=${memberExpr}; _raw=$(_raw_list) || exit 3; _entries=$(printf '%s\\n' "$_raw" | ${SAFE_MEMBER_AWK}); printf '%s\\n' "$_entries" | LC_ALL=C grep -F -x -q -- "$_m" || { printf '%s\\n' "archive member not found: $${displayVar}${ARCHIVE_MEMBER_SEPARATOR}$_m" >&2; exit 3; };`;
  }
  return `_raw=$(_raw_list) || exit 3; _entries=$(printf '%s\\n' "$_raw" | ${SAFE_MEMBER_AWK} | sort -u); _cnt=$(printf '%s\\n' "$_entries" | awk 'NF{c++} END{print c+0}'); if [ "$_cnt" -eq 0 ]; then printf '%s\\n' "archive contains no regular files: $${displayVar}" >&2; exit 3; fi; if [ "$_cnt" -gt 1 ]; then printf '%s\\n' ${quotedHeader}; printf '%s\\n' "$_entries" | head -n ${listLimit} | while IFS= read -r _e; do [ -n "$_e" ] && printf '%s::%s\\n' "$${displayVar}" "$_e"; done; exit 0; fi; _m="$_entries";`;
}

function cliPipelineRunner(options: CompressedReadOptions, maxDecompressedBytes: number): string {
  const cap = `if head -c 1 </dev/null >/dev/null 2>&1; then _cap() { head -c ${maxDecompressedBytes}; }; else _cap() { cat; }; fi;`;
  if (options.mode === 'tail') {
    const sink = options.tailLines > 0
      ? `tail -n ${options.tailLines} | tail -c ${options.tailBytes}`
      : `tail -c ${options.tailBytes}`;
    const limitMb = formatMb(maxDecompressedBytes);
    // 先把最多 32KB 的 tail 结果收拢检查上游退出码，避免损坏包或超限时向 stdout 泄漏不完整/中段数据
    return `${cap} exec 3>&1; _rc=$( ( ( _dec; printf '%s\\n' "$?" >&4 ) | _cap | ${sink} >&3 ) 4>&1 ); _sc=$?; exec 3>&-; if [ "$_rc" -eq 141 ]; then echo 'decompressed log exceeds ${limitMb}MB limit for tail; use grep with a keyword instead' >&2; exit 3; fi; if [ "$_rc" -ne 0 ]; then exit "$_rc"; fi; exit "$_sc"`;
  }
  const pat = options.grepPatternExpr ?? "''";
  return `${cap} exec 3>&1; _rc=$( ( ( _dec 2>/dev/null; printf '%s\\n' "$?" >&4 ) | _cap | LC_ALL=C grep -F -n -i -m 50 -- ${pat} >&3 ) 4>&1 ); _sc=$?; exec 3>&-; if [ "$_sc" -gt 1 ]; then exit "$_sc"; fi; if [ "$_sc" -eq 1 ] && [ "$_rc" -ne 0 ] && [ "$_rc" -ne 141 ]; then echo "cannot read compressed log: $${options.displayVar}" >&2; exit "$_rc"; fi; exit 0`;
}

/**
 * 构建在远端 POSIX /bin/sh 中运行的只读压缩日志读取片段（假设 `$r` 为已解析并校验过白名单的常规文件路径）。
 * 优先调用 python3 标准库（零落盘、防加密包挂起、精确字节上限），缺失时平滑回退到原生 CLI（gzip/bzip2/xz/unzip/tar）。
 */
export function buildCompressedReadScript(options: CompressedReadOptions): string {
  const maxCompressedBytes = options.maxCompressedBytes
    ?? (options.mode === 'tail' ? MAX_TAIL_COMPRESSED_BYTES : MAX_GREP_COMPRESSED_BYTES);
  const maxDecompressedBytes = options.maxDecompressedBytes
    ?? (options.mode === 'tail' ? MAX_TAIL_DECOMPRESSED_BYTES : MAX_GREP_DECOMPRESSED_BYTES);
  const sizeGuard = sizeGuardSnippet(maxCompressedBytes, options.displayVar, options.mode);

  const memberArg = options.memberExpr ?? "''";
  const patternArg = options.mode === 'grep' ? (options.grepPatternExpr ?? "''") : "''";
  const pyCall = `python3 -c ${quoteStaticScript(PYTHON_READER)} "$r" ${shellQuote(options.format)} ${shellQuote(options.mode)} ${maxDecompressedBytes} ${options.tailBytes} ${options.tailLines} "$${options.displayVar}" ${options.listLimit} ${shellQuote(options.listHeader)} ${memberArg} ${patternArg}`;

  const cliSetup = isArchiveFormat(options.format)
    ? archiveCliSetup(options.format, options.memberExpr, options.displayVar, options.listLimit, options.listHeader)
    : singleCliDecompressor(options.format);
  const cliRun = cliPipelineRunner(options, maxDecompressedBytes);

  return `${sizeGuard} if command -v python3 >/dev/null 2>&1; then ${pyCall}; else ${cliSetup} ${cliRun}; fi`;
}
