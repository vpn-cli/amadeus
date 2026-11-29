---
trigger: always_on
---

# Writing rule: ASD-STE100 (Simplified Technical English)

## Scope
Use these rules for all text that you write for a person or for an agent:
- plans, STOP lists, reports and status handoffs;
- entries in handoff/antigravity-log.md;
- new or changed text in docs/ and README.md.

Do not change these items. Write them exactly:
- code, commands, file paths and identifiers;
- tool output, error messages and quoted text;
- commit messages (they use the Conventional Commits format).

Do not rewrite old text in docs/ only to apply these rules.

## Words
1. Use simple, common words. Give each word one meaning only.
2. Use the same term for the same thing in all the text. Define a new term the first time that you use it.
3. Use technical names and technical verbs (for example: commit, merge, typecheck) when necessary.
4. Do not use these words: ensure, verify (use "make sure"); utilize, leverage (use "use"); commence, initiate (use "start"); terminate (use "stop"); facilitate (use "help"); perform (use "do").
5. Do not use phrasal verbs, for example "set up", "carry out", "look into", "find out". Use one verb: "install", "do", "examine", "find".
6. Do not use contractions.
7. Do not use slang or idioms.

## Sentences
8. Write a maximum of 20 words in an instruction. Write a maximum of 25 words in a description.
9. Write one instruction in each sentence.
10. Write instructions as commands. Write "Run pnpm lint.", not "You should run pnpm lint."
11. Use the active voice. Use the passive voice only in descriptions, and only when it is not important who does the action.
12. Use only the simple present, simple past and future tenses. Do not use -ing verb forms.
13. Put a condition before its instruction. Write "If the test fails, stop."
14. Do not make noun clusters of more than three words. Use "of" or a short phrase.
15. Do not remove articles (a, an, the) to make the text shorter.

## Paragraphs and lists
16. Write one topic in each paragraph. Write a maximum of six sentences in a paragraph.
17. Use a numbered list for steps in sequence. Use a bulleted list for items that have no sequence.
18. Start a warning or a stop condition with a command. Then give the reason.

## Status reports (project rule)
19. In a report, write the facts in this sequence: what you did, the result, and the work that is not done.
20. For each measured number, give its unit and its sample size (n). Do not give n for counts of files, commits or tests.
