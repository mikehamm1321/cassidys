import { api } from "../api";
import { usePoll } from "../usePoll";
import { fmtTime } from "../util";

interface Row { actor: string; role: string; action: string; data: unknown; at: string }

export default function Audit() {
  const { data, error } = usePoll(() => api<Row[]>("/api/admin/audit"), 0);
  return (
    <section>
      <h2>Audit log (last 200)</h2>
      {error && <div className="err">{error}</div>}
      {data && (
        <table className="tbl"><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Details</th></tr></thead>
          <tbody>{data.map((r, i) => (
            <tr key={i}><td>{fmtTime(r.at)}</td><td>{r.actor} ({r.role})</td><td>{r.action}</td>
              <td className="small">{r.data ? JSON.stringify(r.data) : ""}</td></tr>
          ))}</tbody></table>
      )}
    </section>
  );
}
