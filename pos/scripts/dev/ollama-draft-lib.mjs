const MAX_CHARS = 24000;
export function validateSource(path) {
  if (
    typeof path !== 'string' ||
    !/^(apps|packages|services|tests|docs|scripts)\/[a-zA-Z0-9_./-]+\.(ts|tsx|mjs|md)$/.test(
      path,
    ) ||
    path
      .split('/')
      .some(
        (part) =>
          part === '..' ||
          part.startsWith('.') ||
          ['node_modules', 'dist', 'backups'].includes(part),
      )
  )
    throw new Error('Use an explicit project source/document path');
}
export function validateCard(card) {
  if (
    !card ||
    !/^[a-z0-9][a-z0-9-]{0,60}$/.test(card.id) ||
    typeof card.objective !== 'string' ||
    !card.objective.trim() ||
    card.objective.length > 2000 ||
    !Array.isArray(card.files) ||
    card.files.length < 1 ||
    card.files.length > 4
  )
    throw new Error('Invalid bounded task card');
  for (const file of card.files) {
    validateSource(file.path);
    if (
      !Number.isInteger(file.start) ||
      !Number.isInteger(file.end) ||
      file.start < 1 ||
      file.end < file.start ||
      file.end - file.start > 299
    )
      throw new Error('Select 1–300 source lines per file');
  }
  return card;
}
export function buildPacket(card, read) {
  validateCard(card);
  const sections = card.files.map((file) => {
    const lines = read(file.path).split(/\r?\n/);
    if (file.end > lines.length) throw new Error(`Range exceeds ${file.path}`);
    return `SOURCE ${file.path}\n${lines
      .slice(file.start - 1, file.end)
      .map((line, index) => `${file.start + index}: ${line}`)
      .join('\n')}\nEND SOURCE`;
  });
  const packet = `TASK ${card.id}\n${card.objective}\n\n${sections.join('\n\n')}`;
  if (Buffer.byteLength(packet, 'utf8') > MAX_CHARS)
    throw new Error('Packet exceeds 24000 characters; narrow the ranges');
  return packet;
}
/** Conservative byte/token upper bound plus system/template and completion space. */
export function contextWindow(packet) {
  const needed = Buffer.byteLength(packet, 'utf8') + 3000;
  return needed <= 8192 ? 8192 : needed <= 16384 ? 16384 : 32768;
}
export function localModel(tags, info, name) {
  if (
    !tags.models?.some((model) => model.name === name) ||
    /cloud/i.test(name) ||
    info.remote_host ||
    info.remote_model
  )
    throw new Error('Choose an already installed local model; cloud models are refused');
  return name;
}
export function validateReport(response) {
  if (
    response.done !== true ||
    response.done_reason !== 'stop' ||
    typeof response.message?.content !== 'string' ||
    !response.message.content.trim() ||
    response.message.content.length > 16000
  )
    throw new Error(
      'Incomplete or oversized report; narrow the task, do not treat partial output as reviewed',
    );
  return response.message.content;
}
