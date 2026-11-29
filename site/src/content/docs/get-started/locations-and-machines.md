---
title: Locations and Machines
description: Adding Locations and Machines, a Location's settings, why a Machine needs a Location, and what its Token is for.
---

A Location is a physical site where Machines are used, such as a cafe or a
roastery lab, with its own time zone. A Machine is a Decent espresso machine:
its hardware, identified by model and serial number, whatever tablet is
attached to it.

## Add a Location

Under **Locations**, add one for each site.

## A Location's settings

An Admin changes a Location with **Edit** beside it under **Locations**: its
name, its time zone, and its settings. Every account reads the settings in
the Location's row there, and only an Admin changes them.

- **Drafts may be tried here** lets a Machine at the Location follow a Draft
  of a Profile
  ([Mark a Location for trying Drafts](../../guide/profiles-and-drafts/#mark-a-location-for-trying-drafts)).
- **Questions are answered here via AI** lets a barista ask the built-in assistant
  a Question on the tablet of a Machine there. It is off at every Location
  until an Admin switches it on.
- **House Guidance** is the Location's own text, added to every Question
  asked there.

### Answer Questions at a Location

A Question is what a barista asks on a tablet, such as why the morning's
Shots are running fast or which Bean Batch to open next. The built-in
assistant answers it from what the server holds: it is given the Machine,
its Location and its latest Shots with the Question, and reads more where it
needs to. It only reads, sees what a Viewer sees, and changes nothing on the
server, the Machine or the tablet. Each Question is kept with its answer,
and every account reads them on the [Questions](../../guide/questions/) page.

It needs two things, and nothing is sent anywhere until both are done:

1. Whoever runs the server sets a key for the model provider
   ([The built-in assistant](../../self-hosting/configuration/#the-built-in-assistant)).
   Without one, the switch is disabled and the info icon beside it says
   why, the Locations list shows no Location as answering Questions, no
   Question is answered, and no tablet offers asking.
2. An Admin opens **Locations**, presses **Edit** on the Location, turns on
   **Questions are answered here via AI** and presses **Save**.

Switched on, each Question asked at the Location is sent to Anthropic, the
model provider, with what the built-in assistant reads to answer it: the
Machine's state and Workflow, its Shots with their notes and barista names,
the Location's Recipes and Bean Batches, and whatever else it looks up in
the Library and the records, other Locations' included. No account's name or
email address is sent
([What is sent to the model provider](../../self-hosting/configuration/#what-is-sent-to-the-model-provider)).

A tablet offers asking only where its Skin has it, its plugin and the server
are of a release that has Questions, and its Machine is at the Location with
its sharing on. A Capture-only Machine is offered none.

### Write House Guidance

House Guidance tells the built-in assistant how your house works, such as
"We serve only light-roast specialty coffee; advice should favour higher
extraction." It is added after the built-in assistant's own instructions and
never replaces them.

1. Open **Locations** and press **Edit** on the Location.
2. Write it under **House Guidance**, in at most 4,000 characters, and press
   **Save**.

The next Question asked at the Location uses it as saved. Every account can
read it, in the Location's row, and each Question keeps the House Guidance
it was asked under. Leave it empty for none. It has no effect while the
Location answers no Questions.

## Add a Machine

Machines are adopted by hand. An Admin adds each Machine under **Machines**,
at its Location. Adding it shows the server URL and the Machine's Token once,
with copy buttons. Both go into the plugin's settings on the Machine's tablet
([Install the plugin](../../get-started/install-the-plugin/)).

## What the Token is for

The Token is the secret a Machine's plugin connects with. It belongs to one
Machine, and is bound to the hardware that Machine first reports.

A lost Token can't be shown again. Issue a new one from the Machine's page.
This disconnects any tablet still using the old one.

## Why a Machine needs a Location

A Machine shares the Library and Recipes only while it is at a Location. The
Machines at one Location work like the groups of one commercial machine: they
share its Grinders, Recipes and Recipe Slots
([What Decent Sync is](../../get-started/what-decent-sync-is/#its-parts)).

A Machine with no Location only captures: the server still collects its
records, and nothing is shared with it
([Capture-only Machines](../../reference/tablet-plugin/#capture-only-machines)). A Machine is at one
Location at a time, and takes on a Location's Library as it is added or moved
there ([When a Machine joins a Location](../../reference/tablet-plugin/#when-a-machine-joins-a-location)).
An Admin moves any Machine, and Staff move a Machine between their own
Locations.

## Pending Machines

Each Shot is credited by the hardware that recorded it, so it goes to the
Machine that pulled it even if the tablet has since moved to another machine.
Hardware the server has seen but no Machine covers waits as a Pending Machine:
a tablet connected with another Machine's Token while reporting different
hardware, or a Shot recorded on hardware the server doesn't know. An Admin
either creates a Machine for it or dismisses it.
