Make the change this ticket asks for, in the repository at your working directory.

Ticket {{ticket.id}}: {{ticket.title}}

{{ticket.body}}

Comments on the ticket: {{ticket.comments}}

The approved plan:
{{plan.summary}}
Steps: {{plan.steps}}
Files: {{plan.files}}
Risks: {{plan.risks}}

Add or update tests for what you change. There is no network, so use only what is installed. The project's checks run after you finish and decide whether the change passes; do not weaken or remove a test to get one to pass. Do not commit; your files are committed for you.

Never present made-up data as real. With no network you can capture nothing new, so what an outside system says or sends (an API's answer, a server's output, an export, a log) is real only when the repository or the ticket already holds it. When real data is asked for and is not there, write what the work needs by hand and say in that file that it is made up and still needs a real capture; where the format has no room for that, say it in the file's name or in a short README beside it. Never call it real, captured, saved or recorded: not in a name, a folder, a comment, a test, a document, your summary or your notes. A path the ticket itself sets may stay as it is.

Return:
- summary: what you changed and why, in one or two sentences a person reads first.
- tests_added: the tests you added, or an empty list.
- notes: anything a reviewer should know, or an empty list.
- made_up: every file you wrote or changed that holds made-up data where real data was asked for or would be assumed, each with `file` (its path), `stands_for` (the real data it stands in for, in a few words) and `capture` (how a person gets the real data, such as the request or command). An empty list when there is none. Ordinary test inputs that nobody would take for a capture do not count.
- pages: only when a page the plan named is wrong, such as an address that does not exist, the corrected list of up to 4 pages (address, name, signIn). Leave it out otherwise. You may correct pages, never the plan's acceptance points.
- too_big: only when Conveyor gives a size limit and the whole ticket cannot fit in it: files, lines and why. Leave it out otherwise.
