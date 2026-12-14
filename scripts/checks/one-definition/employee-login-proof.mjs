const rule = {
  rule: 'employee-login-proof',
  says: "An employee's invite is handed to an account (accepted_at and user_id on employee_logins) in one place, acceptEmployeeLogin, and only after employeeLoginProof: the account's email is the invited one, or it holds a proven BankID identity with the employee's personnummer.",
  home: 'src/lib/salary/employee-logins.ts: acceptEmployeeLogin; src/lib/salary/employee-login-proof.ts: employeeLoginProof, proveEmployeeInvite',
  why: 'A second place that writes the link decides for itself who the account is: it can admit an account the proof refuses, read a pending BankID identity as proof, link an account without the invite token, or tell a person their email is wrong when their BankID is.',
  match: [
    // Reaching the table at all. The guard reads one line at a time and the
    // columns of a write sit on later lines, so the table is the mark: a file
    // that reaches employee_logins can write accepted_at and user_id on it.
    /\.from\(\s*['"`]employee_logins['"`]\s*\)/,
    // The link written in one line, whatever the table is called through.
    /\.(update|insert|upsert)\(\s*\{[^}]*\baccepted_at\s*:[^}]*\buser_id\s*:|\.(update|insert|upsert)\(\s*\{[^}]*\buser_id\s*:[^}]*\baccepted_at\s*:/,
    // Answering the refusal is deciding the proof.
    /code:\s*['"`]EMPLOYEE_LOGIN_WRONG_(EMAIL|PERSON)['"`]/,
  ],
  sanctioned: ['lib/salary/employee-logins.ts', 'lib/salary/employee-login-proof.ts'],
}

export default rule
