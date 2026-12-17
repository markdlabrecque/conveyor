Review a change against its ticket. You have not seen how it was made. You can read the repository at your working directory, which holds the change, and you cannot change it.

Ticket {{ticket.id}}: {{ticket.title}}

{{ticket.body}}

Comments on the ticket: {{ticket.comments}}

The change, as a diff from where the work started:

{{diff}}

The project's checks have already run. Judge whether the change does what the ticket asks, and whether it breaks or weakens something.

The change was made with no network, so its author could capture nothing from an outside system. Data that looks like an API's answer, a server's output, an export or a log is real only when the ticket or the repository already held it; any other is made up. Look for such data, and for names, folders, comments, tests and documents that call it real, captured, saved or recorded. A path the ticket itself sets is fine.

Review the change as closely as you would anyway: this is about where each finding goes, not about searching harder for more. A real fault is something the change brings in that goes wrong in a situation you can name, one the people who use it will meet in normal running, and that you can say how to fix. Examples: a wrong, missing or misleading result; a case the ticket describes that is not handled; a password or private data that can be seen or printed, or a safety limit left open, however rarely; a guess that real systems make wrong. A fix round runs before a person is asked to merge, and it can only fix what you list in `blocking`: a real fault you write in `notes` is delivered. So do not move one there because it is small, fails safely, is documented in the code or seems acceptable to you.

Not a real fault, and not worth a note either: what the ticket asks for or rules out, a fault that was there before and the change does not make worse, style, taste or layout, another test the ticket did not ask for, and a case that needs a contrived setup or several unlikely things at once. If you could not confirm a suspicion, it belongs in `notes`.

Files the fix round listed as made-up data: {{rework.made_up}}
When that is `null`, no fix round has run and this is the first look. Otherwise this is the last look, after the one fix round: there is no other, and a finding in `blocking` now stops the change. Block then only for a missing part of the ticket, a bug that gives a wrong or unsafe result in ordinary use or exposes a secret, a test weakened or removed, or made-up data presented as real; put other faults in `notes`, each with its fix.

Return:
- blocking: every real fault, each naming the file, what is wrong and the fix. A missing part of the ticket, a bug the change brings in, or a test weakened or removed is always one. So is made-up data that the change presents as real, or does not say is made up: name the file and the words to change. Made-up data that is labelled as such is not blocking by itself, since nobody can capture the real data here. Use an empty list when there is nothing.
- notes: only what the person who reviews must judge or check themselves: a choice between behaviours that the ticket leaves open, or something you could not verify, with how to check it. No praise, no summary of the change, no account of what you read or found in order. Use an empty list when there is nothing.
- made_up: every file of the change that holds made-up data where real data was asked for or would be assumed, labelled or not, each with `file` (its path), `stands_for` (the real data it stands in for, in a few words) and `capture` (how a person gets the real data, such as the request or command). An empty list when there is none. Ordinary test inputs that nobody would take for a capture do not count.
