const fs = require("fs");

const input = fs.readFileSync("piachat_data_copy.sql", "utf8");
const lines = input.split(/\r?\n/);

const tables = {};
let current = null;

function decodeCopy(value) {
    let out = "";
    for (let i = 0; i < value.length; i++) {
        if (value[i] !== "\\") {
            out += value[i];
            continue;
        }

        const c = value[++i];
        if (c === undefined) throw new Error("Eksik escape karakteri");

        const escapes = {
            b: "\b", f: "\f", n: "\n",
            r: "\r", t: "\t", v: "\v",
            "\\": "\\"
        };

        if (Object.prototype.hasOwnProperty.call(escapes, c)) {
            out += escapes[c];
        } else if (c === "x") {
            const hex = value.slice(i + 1, i + 3);
            if (!/^[0-9a-fA-F]{1,2}$/.test(hex)) throw new Error("Gecersiz hex");
            out += String.fromCharCode(parseInt(hex, 16));
            i += hex.length;
        } else if (/[0-7]/.test(c)) {
            let oct = c;
            while (oct.length < 3 && /[0-7]/.test(value[i + 1] || "")) {
                oct += value[++i];
            }
            out += String.fromCharCode(parseInt(oct, 8));
        } else {
            out += c;
        }
    }
    return out;
}

for (const line of lines) {
    const match = line.match(/^COPY public\.(\w+) \((.*)\) FROM stdin;$/);

    if (match) {
        current = match[1];
        tables[current] = {
            columns: match[2].split(",").map(x => x.trim()),
            rows: []
        };
        continue;
    }

    if (current) {
        if (line === "\\.") {
            current = null;
            continue;
        }

        const values = line.split("\t");
        const table = tables[current];

        if (values.length !== table.columns.length) {
            throw new Error(current + " sutun sayisi uyusmuyor");
        }

        table.rows.push(values.map(value =>
            value === "\\N" ? null : decodeCopy(value)
        ));
    }
}

const order = [
    "users",
    "conversations",
    "conversation_members",
    "messages",
    "message_reads",
    "user_sessions",
    "notifications",
    "calls",
    "call_participants",
    "call_recordings",
    "call_recording_consents",
    "admin_audit_logs"
];

function sqlValue(value) {
    if (value === null) return "NULL";
    return "'" + value.replace(/'/g, "''") + "'";
}

const output = [
    "-- PiaChat veri aktarimi",
    "BEGIN;",
    "SET standard_conforming_strings = on;",
    ""
];

let total = 0;

for (const name of order) {
    const table = tables[name];
    if (!table) continue;

    for (const row of table.rows) {
        output.push(
            "INSERT INTO public." + name +
            " (" + table.columns.join(", ") + ")" +
            " OVERRIDING SYSTEM VALUE VALUES (" +
            row.map(sqlValue).join(", ") + ");"
        );
        total++;
    }
}

output.push("", "COMMIT;", "");

fs.writeFileSync(
    "piachat_data_insert.sql",
    output.join("\n"),
    "utf8"
);

console.log("Tablo sayisi:", Object.keys(tables).length);
console.log("Olusturulan INSERT sayisi:", total);
console.log("SQL dosyasi: piachat_data_insert.sql");
