// Whether a text that is about to be kept, and sent with every conversation, holds a key, a password or a card number. A guess
// from words and looks: it refuses once too often rather than too seldom.

/** What names something that nobody else should have. */
const NAME =
  "(?:\\b(?:pass ?(?:word|code|phrase|wort)|passwd|pwd|pin(?: code)?|otp|(?:verification|security|confirmation|recovery|backup|auth\\w*|sms|login) codes?|cvv2?|cvc2?|(?:api|secret|private|access)[ _-]?keys?|(?:\\w+_)?(?:token|secret|password)|\\w+_key|credentials?|seed phrase|ssn|iban)\\b|密码|密碼|口令|验证码|驗證碼|密钥|密鑰|令牌)";
/** `password: x`, `API_KEY=x`, also with a few words between, as in "the token of the test server: x". */
const GIVEN = new RegExp(`${NAME}[^:=：\\n]{0,40}[:=：]\\s*\\S`, "i");
/** `the password is x1`: a value that is in quotes, has a digit, or ends the text. */
const TOLD = new RegExp(`${NAME}[^:=：\\n]{0,40}?(?:\\b(?:is|was)\\b|是|为|為)\\s*(?:["'\`]|[!-~]*\\d|[!-~]+[.!]?\\s*$)`, "i");
const PREFIX = /\b(sk|pk|rk|ghp|gho|ghs|ghu|glpat|github_pat|xox[abprs]|hf|npm|AKIA|ASIA|AIza|ya29|eyJ)[-_.]?[A-Za-z0-9][\w.-]{12,}/;
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY/;
/** A user and a password in an address. */
const IN_ADDRESS = /:\/\/[^\s/@:]*:[^\s/@]+@/;

/** Whether the digits are those of a payment card: 13 to 19, and the check digit is right. */
function isCard(text: string): boolean {
  const sum = [...text.replace(/\D/g, "")].reverse().reduce((total, digit, index) => {
    const value = Number(digit) * (index % 2 ? 2 : 1);
    return total + (value > 9 ? value - 9 : value);
  }, 0);
  return sum % 10 === 0;
}

/** Long, and letters and digits mixed as no word mixes them. */
function isRandom(word: string): boolean {
  if (word.length < 20) return false;
  const changes = word.match(/[a-z](?=\d)|\d(?=[a-z])/gi)?.length ?? 0;
  return changes >= 3 || (/[a-z]/.test(word) && /[A-Z]/.test(word) && /\d/.test(word) && changes >= 2);
}

/** Whether `text` looks as if it had a key, a password or a card number in it. */
export function hasSecret(text: string): boolean {
  const t = text.normalize("NFKC");
  return (
    [GIVEN, TOLD, PREFIX, PRIVATE_KEY, IN_ADDRESS].some((r) => r.test(t)) ||
    (t.match(/\d(?:[ -]?\d){12,18}/g) ?? []).some(isCard) ||
    t.split(/[^\w+=.~%-]+/).some(isRandom)
  );
}
