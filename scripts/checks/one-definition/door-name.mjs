export default {
  rule: 'door-name',
  says: 'A way in (the inbox address, a connected mailbox, WhatsApp, Kivra, Billo, Peppol, an upload) is named and marked through useDoorName and DoorMark, the names its Vägar in row gives it.',
  home: 'src/components/inkorg/door-icon.tsx: useDoorName, DoorMark',
  why: 'Inkommande, Gjort, Vägar in and the intake source list each named the doors their own way ("Gmail", "hämtad ur mejlboxen", "Kopplad mejlbox"), so one door read as three.',
  match: [
    // The door names read straight from their messages instead of through useDoorName.
    /(?:use|get)Translations\(\s*['"]intake_sources['"]/,
  ],
  sanctioned: ['components/inkorg/door-icon.tsx'],
}
