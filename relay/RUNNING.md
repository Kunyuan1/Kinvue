# Running the household's relay

For whoever runs it: what to set up once, and what to do when something goes wrong. The commands
and settings themselves are in [`README.md`](../README.md#the-relay-kv-39).

**In a hurry?**

- [Someone got into the relay's server](#someone-got-into-the-server)
- [A phone was lost or stolen](#a-phone-was-lost-or-stolen)
- [The check-in computer was stolen](#the-check-in-computer-was-stolen)
- [A key, a card or a backup got out](#a-key-a-card-or-a-backup-got-out)

This is for one household running its own relay (KV-35). It is not legal advice, and it assumes
that no authority has to be told. If anyone else runs the relay for you, if it serves more than one
household, or if you give Kinvue to people outside it, get proper advice first.

## Who runs it

Fill this in on a copy, on paper or in a password manager, and not in this repository. Give one to
someone else who could take over.

| | |
|---|---|
| Who runs the relay | |
| Who can take over | |
| Where the server is, and who pays for it | |
| When the server and its name have to be renewed | |
| Where the restore key for backups is | |
| Where the copies of the backups are | |
| Where the recovery card is | |
| Whom to tell after a break-in: the person who checks in, and each caregiver | |

It is best run by someone who does not follow the person on a phone. The relay records when each
phone fetches check-ins, and whoever runs it could change what it says.

## Setting it up

### As a user of its own

The relay should run as a user that nobody signs in as, and that owns only its own files. On Linux
with systemd, with `main.js` in `/opt/kinvue`, owned by root:

```bash
sudo useradd --system --shell /usr/sbin/nologin kinvue
```

```ini
# /etc/systemd/system/kinvue-relay.service
[Unit]
Description=Kinvue relay
After=network-online.target
Wants=network-online.target

[Service]
User=kinvue
StateDirectory=kinvue
StateDirectoryMode=0700
UMask=0077
Environment=KINVUE_RELAY_DATA=/var/lib/kinvue/relay.json
ExecStart=/usr/bin/node /opt/kinvue/main.js start
Restart=on-failure
LogNamespace=kinvue
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
```

Add the certificate's or the proxy's variables from the README. The one-time token is then in
`/var/lib/kinvue/relay.json.token`: read it with `sudo cat`. If it ran out,
`sudo systemctl kill -s USR2 kinvue-relay` has another made.

This file has been through systemd's own check (`systemd-analyze verify`), and has not run on a
server yet.

### Its name and its certificate

Phones and the check-in computer know the relay by its address, and recovering from a break-in
rests on using the same one again. So whoever has the name, or the certificate's key, can stand in
for the relay.

- **Turn on two-step sign-in where the name is registered**, and where its DNS is if that is
  somewhere else. Have it renew by itself, and keep the renewal date on the page above.
- **Use certificates that last days or weeks and renew by themselves.** This is the only thing that
  limits how long a copied key is any use: phones and computers do not ask whether a certificate
  was revoked, so its key goes on working until it runs out.
- **The simplest way is a reverse proxy that renews them**, on the same machine. A certificate given
  to the relay itself is read only when the relay starts, so each renewal needs a restart, and
  `status` calls one with less than a week left a fault, which one that lasts six days always has.

### Who can get in

- **One account for each person** who looks after the server, with a key and not a password, and
  no shared sign-in. Turn off signing in as root.
- **As few people as can keep it running**, usually two. Take someone's account away the day they
  stop.
- **Use `sudo`** for anything done as the relay or as root. It records who did what:
  `sudo journalctl _COMM=sudo`. `last` shows who signed in, and from where. Someone with root can
  change both, so they help with mistakes, and with a break-in that was careless.
- **Turn on two-step sign-in** at whoever hosts the server. Someone in that account needs no way
  into the server itself.
- **Install security updates automatically.**

What each thing is worth to somebody who gets it:

| What | Reading it gives away | Changing or using it could |
|---|---|---|
| `relay.json` | When check-ins arrived in the last 14 days and were fetched in the last 30 days, how many phones there are, and when any were removed. No name. **And the sealed check-ins that were waiting**, up to 14 days of them, which open for whoever has, or later gets, the key on the phone they are for | Stop or delay check-ins, and make the record of who fetched wrong. It cannot make one up, or let a phone in |
| `relay.json.token` | The way to be the check-in computer, for 15 minutes, only while there is none | The same |
| The certificate's key | | Stand in for the relay, for anyone whose connection they can redirect, until the certificate runs out. **Revoking it does not stop that.** They see when check-ins come and go, get sealed ones, and can hold them back |
| `main.js` | | Run anything as the relay |
| The server's half of the backup key | Nothing: it does not open a backup | Make a false backup |
| A backup | Nothing, without the restore key. With it, all that `relay.json` does, sealed check-ins included | |
| The restore key, kept elsewhere | With a backup, all that `relay.json` does, sealed check-ins included | |
| The log | When check-ins were sent and fetched | |

What opens a check-in is never on the server. It is only on the phone it was sent to and, as the
history itself, on the check-in computer.

### Its log

Each line is one request: its kind, its result and how long it took. There is no health data in it,
no key, no name and no address. But it shows when check-ins were sent and fetched, for as long as
it is kept. **Keep it for 14 days at most**, which is as long as the relay keeps when a check-in
arrived. The relay only writes its log out. Whatever collects it decides how long it is kept, and
that is often months.

With the service above, the relay has a journal of its own, so these limits touch nothing else:

```ini
# /etc/systemd/journald@kinvue.conf
[Journal]
Storage=persistent
MaxRetentionSec=13day
MaxFileSec=1day
SystemMaxUse=200M
ForwardToSyslog=no
```

A journal is deleted a file at a time, once the file was begun more than 13 days ago, and only when
the relay writes something after its current file is a day old. So a line goes when it is between 12
and 14 days old. Without the second limit one file lasts up to a month. Read the log with
`sudo journalctl --namespace=kinvue -u kinvue-relay`.

- **When the relay has stopped, or nothing asks it anything, nothing deletes its log.** Once you no
  longer need it, and within 14 days, delete it with
  `sudo journalctl --namespace=kinvue --rotate --vacuum-time=1s`.
- **Run some other way?** Whatever keeps its output has to delete by age. Docker's usual log keeps
  everything unless it is given a limit, and then only one by size, which can keep a quiet relay's
  log for years.
- **Turn off the proxy's own log for the relay** (`access_log off;` in nginx). It holds what the
  relay leaves out: each caller's address, and the keys and pairing numbers that are part of some
  addresses. If you need it for a while, delete it within 14 days too.
- **Backups of the whole server** keep the log as long as they are kept.
- **If its disk is full**, the relay writes the same line for each request it cannot carry out. That
  is meant: the dashboard and `status` say it once, and the 200 MB above is as far as it can go.

### Watching and backing up

`status` and `backup`, each on a timer that tells you when it fails: see the README's
[Knowing when the relay stops](../README.md#knowing-when-the-relay-stops-kv-361) and
[Backing the relay up](../README.md#backing-the-relay-up-kv-359).

## When something goes wrong

### Someone got into the server

**What they cannot read on the server:** any check-in, reading or note. Those are sealed on the
check-in computer, and only the phone they are for can open them. Names are never there.

**What they may have:** a copy of the sealed check-ins that were waiting, up to 14 days of them.
**These open for whoever has, or later gets, the key on that phone**, so they are not harmless.
And what the table above says of `relay.json` and the log.

**What they may have done:** held check-ins back, made the record of who fetched wrong, or told a
phone that sharing had ended. A phone deletes nothing on the relay's word alone. While a phone was
being paired they could have tried to come between it and the computer, which the code on both
screens catches, if it was compared.

**What they may still be able to do:** with a copy of the certificate's key, and a way to redirect
someone's connection, such as their Wi-Fi or the name's DNS, stand in for the relay until that
certificate runs out. Mending the server does not end this, nor does revoking the certificate.
They can hold check-ins back and see when they come, and cannot read one or make one up.

1. **Take the server off the network**, at its host if you can. Nothing is lost: new check-ins wait
   at the check-in computer. Do not wipe it yet.
2. **Find out since when.** Copy the log, `last` and the `sudo` record somewhere else first. If you
   cannot tell, take it to be since you set the server up.
3. **Tell people now**, before it is mended: the person who checks in first, then each caregiver.
   See [What to tell them](#what-to-tell-them).
4. **Lock them out.** Change the passwords at the host and at whoever sells you the name, replace
   the keys used to sign in to the server, and see that the name still points where it should.
   Have the old certificate revoked, but do not count on it: its key can be used until it runs out.
   Write that date down, and tell the caregivers about a gap before then.
5. **Set up a new server**, not the old one cleaned. Build `main.js` again from a checkout you
   trust, get a new certificate, and **use the same address as before**. Copy nothing over from the
   old server. **Do not restore a backup**, with [one exception](#restoring-a-backup-instead): it is
   not needed, and whoever had the server could have made a false one.
6. **Start the relay, and enter its one-time token** at the check-in computer, under Sharing. That
   computer then puts everyone who has access back by itself, and sends again what they had not
   collected. Nobody pairs again, and the recovery card on paper goes on working. Check that *Who
   has access* is as it should be.
7. **Remove anyone paired since the break-in** if the code was not compared on both screens, and
   pair them again.
8. **Make a new backup key** with `backup-key`, in a new folder for backups, and keep the new
   restore key. Delete the old backups, and the copies of them, once you no longer need them to find
   out what happened.
9. **Delete the old server**, and the copy of its log once you no longer need it.

**If you want nobody ever to open the sealed check-ins that were copied**, each phone has to delete
the key that opens them. It does so when it is removed. Without this, someone who has the copies and
later gets into that phone could read them. It does not help against someone who has the phone's key
already.

1. Once the new relay runs, remove the phone at the check-in computer.
2. Have the caregiver open the app with a connection, and **wait until it says that sharing has
   ended**. Until then the phone still has the key. The check-in computer cannot tell you this, so
   ask them.
3. Pair it again.

**It costs each of them their older history.** The phone deletes every check-in it had, and a phone
that is paired gets only those that the person's usual is worked out from, and later ones. The
approval says from which day. The check-in computer keeps them all.

**What this cannot do:**

- A phone that was removed before, and had not been opened since, is not told by the new relay. It
  keeps the check-ins it had.
- **It forgets that a recovery card was used.** If one was, within the last 72 hours, sharing no
  longer ends by itself. **Use the card again** once the computer is enrolled: its 72 hours start
  from the beginning. Kinvue says so there only if it had seen the first use, so ask whoever has
  the card.
- The record of when each phone fetched starts again.
- **If the address cannot be used again**, everyone has to pair again. Under *Who has access*, with
  the old relay stopped, choose *Remove* for each person, and then take them off the list without
  the relay. Then Sharing takes a different relay's address. The phones are not told: see
  [Phones that are never told](#phones-that-are-never-told).

#### Restoring a backup instead

Only one that was made **before** the break-in, and that has been since then where the server could
not change it: a copy on a disk that was unplugged, or one that another machine fetched. If the
server sent its copies away itself, it could have put a false one among them with an old date, so
use none of those. If you do not know since when, use none.

It keeps what a relay started with nothing forgets: a recovery card in use, a phone removed that has
not heard, and when phones fetched. A false one could not let anybody read a check-in, since the
check-in computer seals only for the people approved there. It could shut that computer out, or end
sharing for everyone.

Name the file: `node main.js restore --not-newest <file>`, as in
[Backing the relay up](../README.md#backing-the-relay-up-kv-359). If a recovery card was in use in
it, `restore` stops and asks about that. The check-in computer needs no token then, and tells the
relay what changed since, once Kinvue is opened there. Then go on from step 7.

### A phone was lost or stolen

1. **At the check-in computer, remove that person** under *Who has access*. From then on nothing
   more is sent to that phone, and what was waiting for it is deleted. It deletes what it holds the
   next time the app is opened with a connection.
2. **Erase the phone from afar**, with Google's *Find Hub* or whatever its owner uses. A phone that
   is kept offline keeps what it has.
3. **Take what was on it as read if someone could unlock it.** The app asks for the phone's own lock
   when it starts, when the screen has gone dark, and after more than a minute in another app.
4. **Pair the new phone.** Nobody else has to do anything: each phone has keys of its own. The relay
   needs nothing done either.

### The check-in computer was stolen

The history is on it, encrypted for the account it was made in. Whoever can sign in to that account
can read it all. Nothing at the relay changes that. What the relay can still stop is somebody
sending false check-ins from it, or seeing when phones fetch.

1. **Use the recovery card**, on any computer with Kinvue. Sharing ends for everyone 72 hours
   later, and each phone deletes its copy once it hears. Whoever has the computer open can call the
   card off, so look at a phone the next day: it says when sharing will end, or that this was called
   off.
2. **If the card was called off, there is none, or 72 hours is too long, stop the relay.** From then
   on nothing comes in or goes out. The phones keep what they have, and do not hear that anything
   ended. Keep `relay.json`: the card works only at a relay that has it, so without that file, or a
   backup of it, sharing cannot be ended on the phones. [Its log](#its-log) is then yours to delete.
3. **Change the password** of the computer's account, if it is one that can be changed from
   elsewhere, and of anything that was signed in on it.
4. **Have the SmartSpectra key replaced** at Presage. It is on that computer.
5. **Tell people**, as below. Here the check-ins themselves may have been read.
6. **On the new computer**, restore the history from an export, if there is one. If the card was
   used, wait until the 72 hours are over and then have the relay make a new token, with
   `sudo systemctl kill -s USR2 kinvue-relay` or by starting it again. It makes none by itself. If
   the card was not used, stop the relay, move its file away and start it again: see
   [Phones that are never told](#phones-that-are-never-told). Then set sharing up from the
   beginning, pair every phone, and make a new recovery card.

### A key, a card or a backup got out

| What | What to do |
|---|---|
| **A recovery card** was lost or seen | Make a new one at the check-in computer. The old one stops working at once |
| **A recovery card was used** and should not have been | Cancel it at the check-in computer within the 72 hours. The dashboard says so at the top. Then make a new card |
| **The restore key** | Move the server's half away, make a new key with `backup-key`, and delete every backup made with the old one. It opens those, with the sealed check-ins that were waiting when each was made. If someone may have had both, tell people, as for a break-in |
| **A backup**, without its key | Nothing. It cannot be opened |
| **The one-time token**, before it was used | Have another made, which ends the first. If the computer is then refused, someone else was first: stop the relay, move its file away and start it again |
| **The certificate's key** | Get a new certificate, with a new key. Have the old one revoked, though its key can still be used until it runs out. Look into how it got out: it is a file on the server, so see [Someone got into the server](#someone-got-into-the-server) |
| **An exported history** | If it has a passphrase, it is as safe as that. If not, whoever has it can read every check-in and note |

### Phones that are never told

A phone paired through a relay that is gone, or that was started again without the computer it was
paired with, goes on trying and keeps what it has. **Tell each caregiver.** Once the phone has had
nothing from the relay for about a week, and has asked on three days or more, the app offers *Stop
following* under that person. It deletes their check-ins and keys from the phone, and leaves
everyone else followed there as they are.

To follow the same person again, they can pair at once, and need not wait for that. Until the old
one is gone its name is taken, so the new one needs another for now.

### What to tell them

Tell them soon, and plainly, even if little was lost. They cannot find out any other way.

- **What happened, and since when**, as far as you know. Say what you do not know.
- **What could have been seen.** For the server: when check-ins were sent and collected, and not
  what was in them, though sealed copies may have been taken that someone who gets into the phone
  could open. For a phone or the check-in computer: the check-ins themselves, if someone could
  unlock it.
- **What you have done**, and whether they have to do anything.
- **That a check-in may have come late, or not at all**, so a gap in those days means nothing.

The person who checks in decides whether to go on sharing. Ask them before setting it up again.

### Afterwards

Write down what happened, when you noticed and what you did, and keep it with the page about who
runs the relay. If a step here was wrong or missing, change it.
