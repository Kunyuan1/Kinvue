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

### Who can get in

- **One account for each person** who looks after the server, with a key and not a password, and
  no shared sign-in. Turn off signing in as root.
- **As few people as can keep it running**, usually two. Take someone's account away the day they
  stop.
- **Use `sudo`** for anything done as the relay or as root. It records who did what:
  `sudo journalctl _COMM=sudo`. `last` shows who signed in, and from where. Someone with root can
  change both, so they help with mistakes, and with a break-in that was careless.
- **Turn on two-step sign-in** at whoever hosts the server and whoever sells you its name. Someone
  in either account needs no way into the server itself.
- **Install security updates automatically.**

What each thing is worth to somebody who gets it:

| What | Reading it gives away | Changing or using it could |
|---|---|---|
| `relay.json` | When check-ins arrived in the last 14 days and were fetched in the last 30, how many phones there are, and when any were removed. **No check-in, and no name** | Stop or delay check-ins, and make the record of who fetched wrong. It cannot make one up, or let a phone in |
| `relay.json.token` | The way to be the check-in computer, for 15 minutes, only while there is none | The same |
| The certificate's key | | Pretend to be the relay, with all that `relay.json` gives away |
| `main.js` | | Run anything as the relay |
| The server's half of the backup key | Nothing: it does not open a backup | Make a false backup |
| A backup | Nothing, without the restore key | |
| The restore key, kept elsewhere | With a backup, what `relay.json` gives away | |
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

A journal is deleted a file at a time, so a line can outlast the first limit by the second: 13 days
and one make 14. The usual second limit is a month. Read it with
`sudo journalctl --namespace=kinvue -u kinvue-relay`.

- **Run some other way?** Whatever keeps its output has to delete by age. Limits by size alone,
  which is all that Docker's usual log has, can keep a quiet relay's log for years.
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

**What they cannot have read:** any check-in, reading, note or name. Those are sealed on the
check-in computer, and only the phone they are for can open them.

**What they may have:** a copy of the sealed check-ins that were waiting, up to 14 days of them,
and what the table above says of `relay.json` and the log.

**What they may have done:** held check-ins back, made the record of who fetched wrong, or told a
phone that sharing had ended. A phone deletes nothing on the relay's word alone. While a phone was
being paired they could have tried to come between it and the computer, which the code on both
screens catches, if it was compared.

1. **Take the server off the network**, at its host if you can. Nothing is lost: new check-ins wait
   at the check-in computer. Do not wipe it yet.
2. **Find out since when.** Copy the log, `last` and the `sudo` record somewhere else first. If you
   cannot tell, take it to be since you set the server up.
3. **Tell people now**, before it is mended: the person who checks in first, then each caregiver.
   See [What to tell them](#what-to-tell-them).
4. **Lock them out.** Change the passwords at the host and at whoever sells you the name, replace
   the keys used to sign in to the server, and have the old certificate revoked.
5. **Set up a new server**, not the old one cleaned. Build `main.js` again from a checkout you
   trust, get a new certificate, and **use the same address as before**. Copy nothing over from the
   old server. **Do not restore a backup**: whoever had the server could have made a false one, and
   it is not needed.
6. **Start the relay, and enter its one-time token** at the check-in computer, under Sharing. That
   computer then puts everyone who has access back by itself, and sends again what they had not
   collected. Nobody pairs again, and the recovery card on paper goes on working. Check that *Who
   has access* is as it should be.
7. **Remove anyone paired since the break-in** if the code was not compared on both screens, and
   pair them again.
8. **Make a new backup key** with `backup-key`, in a new folder for backups, and keep the new
   restore key. Delete the old backups, and the copies of them, once you no longer need them to find
   out what happened.
9. **Delete the old server.**

**If you want nobody ever to open the sealed check-ins that were copied**, remove each phone at the
check-in computer once the new relay runs, have each caregiver open the app so that it hears, and
then pair it again. The phone then deletes the only key that opens them. Without this, someone who
has the copies and later gets into that phone could read them. It does not help against someone who
had the phone's key already.

**What this cannot do:**

- A phone that was removed before, and had not been opened since, is not told by the new relay. It
  keeps the check-ins it had.
- The record of when each phone fetched starts again.
- **If the address cannot be used again**, everyone has to pair again. Under *Who has access*, with
  the old relay stopped, choose *Remove* for each person, and then take them off the list without
  the relay. Then Sharing takes a different relay's address. The phones are not told: see
  [Phones that are never told](#phones-that-are-never-told).

### A phone was lost or stolen

1. **At the check-in computer, remove that person** under *Who has access*. From then on nothing
   more is sent to that phone, and what was waiting for it is deleted. It deletes what it holds the
   next time the app is opened with a connection.
2. **Erase the phone from afar**, with Google's *Find Hub* or whatever its owner uses. A phone that
   is kept offline keeps what it has.
3. **Take what was on it as read if someone could unlock it.** The app asks for the phone's own lock
   when it starts, and again after more than a minute away from it.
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
   ended.
3. **Change the password** of the computer's account, if it is one that can be changed from
   elsewhere, and of anything that was signed in on it.
4. **Have the SmartSpectra key replaced** at Presage. It is on that computer.
5. **Tell people**, as below. Here the check-ins themselves may have been read.
6. **On the new computer**, restore the history from an export, if there is one. If the card was
   used, the relay gives a new token once the 72 hours are over. If not, stop the relay, move its
   file away and start it again: see [Phones that are never told](#phones-that-are-never-told).
   Then set sharing up from the beginning, pair every phone, and make a new recovery card.

### A key, a card or a backup got out

| What | What to do |
|---|---|
| **A recovery card** was lost or seen | Make a new one at the check-in computer. The old one stops working at once |
| **A recovery card was used** and should not have been | Cancel it at the check-in computer within the 72 hours. The dashboard says so at the top. Then make a new card |
| **The restore key** | Move the server's half away, make a new key with `backup-key`, and delete every backup made with the old one. It opens those, and nothing in them is a check-in |
| **A backup**, without its key | Nothing. It cannot be opened |
| **The one-time token**, before it was used | Have another made, which ends the first. If the computer is then refused, someone else was first: stop the relay, move its file away and start it again |
| **The certificate's key** | Have the certificate revoked and get a new one. Look into how it got out: it is a file on the server |
| **An exported history** | If it has a passphrase, it is as safe as that. If not, whoever has it can read every check-in and note |

### Phones that are never told

A phone paired through a relay that is gone, or that was started again without the computer it was
paired with, goes on trying and keeps what it has. The app cannot let go of it yet
([#364](https://github.com/Kunyuan1/Kinvue/issues/364)). Ask each caregiver to clear the app's
storage in the phone's settings, or to remove the app, and then to pair again. That takes everyone
else they follow on that phone with it, so those have to be paired again too.

### What to tell them

Tell them soon, and plainly, even if little was lost. They cannot find out any other way.

- **What happened, and since when**, as far as you know. Say what you do not know.
- **What could have been seen.** For the server: when check-ins were sent and collected, and not
  what was in them. For a phone or the check-in computer: the check-ins themselves, if someone could
  unlock it.
- **What you have done**, and whether they have to do anything.
- **That a check-in may have come late, or not at all**, so a gap in those days means nothing.

The person who checks in decides whether to go on sharing. Ask them before setting it up again.

### Afterwards

Write down what happened, when you noticed and what you did, and keep it with the page about who
runs the relay. If a step here was wrong or missing, change it.
