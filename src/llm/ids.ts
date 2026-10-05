// Node 07 spec 4.1: the Worker mints every new call ID. The provider ID is a transport detail.
export function mintToolUseId(assistantSeq: number, toolIndex: number): string {
  return `tu_${assistantSeq}_${toolIndex}`;
}
