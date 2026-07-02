import * as join from './join.js';
import * as leave from './leave.js';
import * as dial from './dial.js';
import * as hangup from './hangup.js';
import * as dtmf from './dtmf.js';
import * as contacts from './contacts.js';
import * as settings from './settings.js';
import * as admin from './admin.js';

export const commands = [join, leave, dial, hangup, dtmf, contacts, settings, admin];
export const commandMap = new Map(commands.map((c) => [c.data.name, c]));
