export default {
  rule: 'worked-day-shifts',
  says: 'When a day was worked is its shifts, read from the row with shiftsOfDay and written with shiftColumns. start_time and end_time alone are the first start and the last end, with the breaks still in them.',
  home: 'src/lib/salary/worked-shifts.ts: shiftsOfDay, shiftColumns',
  why: 'The OB rules read start_time to end_time as one shift: a Saturday from 12:00 to 21:00 with an hour off was paid nine hours of OB, and a day of two shifts was paid for the hours between them.',
  scan: ['app/api/', 'lib/operations/', 'lib/salary/'],
  match: [
    // A select of the register's times that leaves the list out.
    /['"`][^'"`]*\bhours, (?:[\w, ]*\b)?start_time, end_time\b(?!, shifts)[^'"`]*['"`]/,
  ],
  allowed: {
    'lib/salary/worked-hours-reports.ts':
      'employee_worked_hours_reports, the hours an employee reports: a table of its own with one start and one end.',
  },
}
