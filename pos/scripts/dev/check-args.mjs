/** Parse before launching any commands; option values are never package names. */
export function parseCheckArgs(args) {
  const names = [];
  let only = null;
  let noFormat = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--no-format') noFormat = true;
    else if (arg === '--only') {
      only = args[++i];
      if (!['typecheck', 'lint', 'test'].includes(only)) throw new Error('Invalid --only value');
    } else if (/^(?:@cassidys\/)?[a-z0-9]+(?:-[a-z0-9]+)*$/.test(arg)) names.push(arg);
    else throw new Error(`Invalid option or package: ${arg}`);
  }
  if (names.length === 0) throw new Error('At least one package is required');
  return { names, only, noFormat };
}
