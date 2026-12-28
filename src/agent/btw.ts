export const BTW_INSTRUCTIONS =
  "The user is asking a quick side question about the conversation so far. " +
  "Answer directly and concisely in markdown from what you already know. " +
  "Do not call any tools and do not take any actions.";

export function buildBtwPrompt(question: string): string {
  return `${BTW_INSTRUCTIONS}\n\n${question.trim()}`;
}
