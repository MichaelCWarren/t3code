const MAX_MESSAGE_CHARS = 2_000;

export const truncate = (text: string) => text.slice(0, MAX_MESSAGE_CHARS);
export const tail = (text: string) => text.slice(-MAX_MESSAGE_CHARS);
