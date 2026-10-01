export const TEMP_USER_PREFIX = 'temp-';

export function isTempUser(userId: string): boolean {
  return userId.startsWith(TEMP_USER_PREFIX);
}

export function createChatId(): string {
  return crypto.randomUUID();
}
