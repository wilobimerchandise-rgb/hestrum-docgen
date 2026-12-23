import { useApp } from '../state/session.tsx';

export function Settings() {
  const { config } = useApp();
  return (
    <>
      <h1 tabIndex={-1}>Settings</h1>
      <ul className="cards">
        <li className="card">
          <p className="title"><strong>Signature and stamp</strong></p>
          <p>Upload or draw the Owner's signature and choose what the stamp shows on your documents.</p>
          <a className="btn" href={config.signaturePage}>Open signature and stamp</a>
        </li>
      </ul>
    </>
  );
}
