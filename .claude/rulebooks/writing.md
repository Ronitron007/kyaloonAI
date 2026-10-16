# Writing `rules.writing`

- In replies, use the concise register of `rules.replies`.

- Write docs, READMEs, and PR text in ASD-STE100 Simplified Technical English (STE). In replies, use STE only when the user asks for it or presses for an explanation.

- To write STE, load the `ste-writing` skill, draft, and lint with `python3 ~/.claude/skills/ste-writing/ste-lint.py <file>`. If the skill is not installed, apply the rules below.

- Use active voice and simple tenses. Keep the articles.

- Write a maximum of 20 words in an instruction sentence and 25 words in a descriptive sentence.

- Write a maximum of 6 sentences in a paragraph, with one topic.

- Write one instruction in each sentence, in command form.

- Define each term the first time that you use it.

- Do not use semicolons, contractions, long dashes, or colons in the middle of a sentence. A colon before a list is correct.

- Use vertical lists with one action in each item. Put a condition before its command.

- In files, put a blank line between list items. The linter counts a list with no blank lines as one paragraph.
