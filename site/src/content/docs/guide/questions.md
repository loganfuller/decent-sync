---
title: Questions
description: Reading what baristas asked the built-in assistant, what they were told, and what it cost.
---

A Question is what a barista asks the built-in assistant on a tablet. Each one is kept with its answer, and the **Questions** page lists them all. This page covers who reads it, finding a Question, what each Location's Questions cost in tokens, opening a Question, how one ended, and reading Questions with an assistant.

Question, Conversation, House Guidance and the built-in assistant are defined in the [Glossary](../../reference/glossary/), with the other words in capitals. A Location answers Questions only once an Admin switches that on ([Answer Questions at a Location](../../get-started/locations-and-machines/#answer-questions-at-a-location)).

**Questions** is in the main nav only while Questions are in use: the server has a key for the model provider and at least one Location answers Questions. It appears once an Admin switches on the first Location, and goes once the last is switched off. The nav changes at once, without a reload, in the browser tab where the Location is saved; any other tab that already has the management interface open, the Admin's own or anyone else's, shows the change once it is reloaded. The page and each Question still open by their address, or from a link elsewhere, so the Questions asked before they were switched off can still be read.

## Who reads it

Every account does: Admins, Staff and Viewers, at every Location, whichever Locations they work at. Nothing on the page changes anything. A Question can't be edited, and they are kept without limit: only deleting its Machine deletes its Questions.

A Question shows the barista's name where the tablet gave one, as a Shot does. It never names an account.

## Find a Question

1. Open **Questions**, or go to `/questions` when it is not in the main nav. Every Question from every Location is listed, newest first.
2. Choose **Today**, **Yesterday**, **7 days** or **30 days**, or **Custom** for a **From** and a **To** date, each with a time if you want one.
3. Choose **Filters**, and a **Location** or a **Machine**.

Each row has when the Question was asked, its Location, its Machine, the barista, how it ended and the start of the question.

- Times are shown in the time zone of the Location the Question was asked at, and dates are read in it too. So **Today** is each Location's own day.
- The Location is the one the Machine was at when the Question was asked, wherever the Machine is now.
- The filters are kept in the page's address, so a filtered list can be reloaded or shared. **Clear** removes them.

## See what each Location's Questions used

Above the list, **Tokens by Location** totals the Questions the dates and filters give, at each Location: every page of them, not only the one shown. With more than one Location it adds a row for **Every Location**.

| Column | What it counts |
|---|---|
| **Questions** | How many were asked there, however they ended. |
| **Tokens in** | Everything sent to the model: the instructions, the tools, the snapshot of the Machine, what the tools returned, and the Question. |
| **From cache** | The part of the tokens in that the model provider had kept from an earlier request. It is billed at a lower price. |
| **Tokens out** | What the model wrote, its thinking included. |

Decent Sync shows tokens, not money, as the price of a token is the model provider's and changes with the model. To see one cafe's morning, choose its Location and **Today**.

## Open a Question

Choose a Question's time in the list. Its page has:

- When it was **Asked**, how it **Ended**, its Location, Machine and barista, the language its answer was asked for in, and the **Shot in the graph** on the tablet as it was asked.
- **Model and tokens**: the model that was asked, and the tokens the provider counted for this Question. **Tokens in** is the whole of what was sent. Of it, **Read from cache** and **Written to cache** are what the provider read from and added to what it keeps between requests, and **Not cached** is the rest.
- **Conversation**: the Question and its follow-ups on the same tablet, oldest first, each with its answer. With more than one, the one you opened is marked **This Question**, and each other's time opens its own page. An answer is shown as it was written, so the marks a tablet draws as bold text and bullets show as typed.
- **Tool calls**: each tool the built-in assistant called to answer it, in order, with the input it gave. What a tool returned is not kept.
- **House Guidance**: the Location's House Guidance as the model was given it with this Question. A change made to it since does not show here, so you can tell whether a change helped.

## How a Question ended

| Ended | What happened |
|---|---|
| **Running** | It is still being answered. Its page shows the answer so far, and follows it until it ends. |
| **Finished** | It was answered in full. |
| **Stopped** | The barista stopped it. What was written until then is kept. |
| **Failed** | It could not be answered. Its page says why, with whatever was written before it failed. |

A Question fails when the model provider could not be reached or returned an error, when it declined to answer, when the model stopped without an answer, when the Question was still being answered at its time limit, or when the server stopped or failed while answering it.

## Read Questions with an assistant

An assistant you connect reads the same, with the same filters, so you can ask it to summarise what baristas asked this week or which Questions failed ([Assistants](../../guide/assistants/)). It reads each Question with its answer, and each Location's totals, and on request each Question's tool calls and House Guidance.

The built-in assistant is the one that never reads them. While it answers a Question it is not given the stored Questions, so an answer it gave earlier is not read back as a fact. A follow-up in the same Conversation is the only time it sees earlier answers.
