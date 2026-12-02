export type BenchMode = 'ready' | 'paper-out' | 'paper-low' | 'cover-open' | 'offline' | 'stop';
/** Keep at most five bytes: TCP can split a command anywhere, and tickets can be large. */
export class BenchDrawerCommand {
  private bytes: number[] = [];
  private length = 0;
  receive(chunk: readonly number[]): void {
    this.length += chunk.length;
    if (this.length <= 5) this.bytes.push(...chunk);
  }
  isKick(): boolean {
    return this.length === 5 && this.bytes.join(',') === '27,112,0,25,250';
  }
}

export function benchStatusReply(mode: BenchMode, command: readonly number[]): number | undefined {
  if (
    command.length !== 3 ||
    command[0] !== 16 ||
    command[1] !== 4 ||
    ![1, 2, 4].includes(command[2] ?? 0)
  )
    return undefined;
  if (command[2] === 1 && mode === 'offline') return 0x1a;
  if (command[2] === 2 && mode === 'cover-open') return 0x16;
  if (command[2] === 2 && mode === 'paper-out') return 0x32;
  if (command[2] === 4 && mode === 'paper-out') return 0x72;
  if (command[2] === 4 && mode === 'paper-low') return 0x1e;
  return 0x12;
}
