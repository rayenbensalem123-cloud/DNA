import { useEffect, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';
import { useLanguage } from '../i18n';
import { fmtDate, fmtDateTime, fmtSize } from '../utils';
import LetterForm from '../components/LetterForm';
import Select from '../components/Select';
import PriorityPills from '../components/PriorityPills';

export default function LetterDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const { t } = useLanguage();
  const isAdmin = user?.role === 'admin';
  // The tracking history (entry, transfers, committee events) is private to the bureau d'ordre,
  // unless the admin granted the "tracking" permission to this account.
  const canSeeHistory = isAdmin || user?.role === 'supervisor' || user?.role === 'daf' || Boolean(user?.permissions?.tracking);
  const perms = user?.permissions || {};
  const isReadOnly = !!user?.readOnly && !isAdmin && user?.role !== 'supervisor';
  const isBureau = isAdmin || user?.role === 'supervisor' || user?.role === 'daf';
  const isComite = user?.role === 'agent' || user?.role === 'chef';
  const [letter, setLetter] = useState(null);
  // A comité account holds the letters currently in its comité.
  const holdsLetter = (l) => Boolean(l) && (isBureau || (isComite && Boolean(user.commission) && l.commission === user.commission));
  const canManage = holdsLetter(letter);
  // Field edits: bureau, or a comité with the "edit" permission holding the
  // letter (anywhere, if "view_all" was also granted). Read-only: nothing.
  const canEdit = Boolean(letter) && !isReadOnly && (isBureau || (perms.edit && (canManage || perms.view_all)));
  const readOnlyComite = isComite && Boolean(letter) && !canEdit;
  const canHandleCommittee = canManage;
  const canTransfer = Boolean(letter) && !isReadOnly && (isBureau || (perms.transfer && canManage));
  const [committees, setCommittees] = useState([]);
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [committee, setCommittee] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState('');
  const [previewPiece, setPreviewPiece] = useState(null);
  const [renamePieceId, setRenamePieceId] = useState(null);
  const [renameValue, setRenameValue] = useState('');
  const pendingTransfer = letter?.pendingTransfer || null;

  const timeline = (() => {
    if (!letter) return { rows: [], chain: [], transfers: 0 };
    const nm = (cid) => committees.find((c) => c.id === cid)?.nom || cid || '—';
    const rows = [{ key: 'created', kind: 'assigne', date: letter.createdAt, label: <>Courrier enregistré</>, by: letter.createdByName || '' }];
    (letter.commissionHisto || []).forEach((h) => {
      let label;
      if (h.type === 'assigne') label = <>Envoyé au comité <strong>{nm(h.committee)}</strong></>;
      else if (h.type === 'transfert') label = <>Transféré <strong>{nm(h.fromCommittee)} → {nm(h.committee)}</strong>{h.byName ? <> · demandé par {h.byName}</> : null}{h.approvedByName ? <> · approuvé par {h.approvedByName}</> : null}</>;
      else if (h.type === 'retire') label = <>Retiré du comité <strong>{nm(h.fromCommittee)}</strong></>;
      else if (h.type === 'vu_comite' || h.type === 'recu_comite') label = <>Ouvert par le comité <strong>{nm(h.committee)}</strong></>;
      else if (h.type === 'traite_comite') label = <>Terminé et archivé par <strong>{nm(h.committee)}</strong></>;
      else label = <>Note ({nm(h.committee)})</>;
      rows.push({ key: h.id, kind: h.type, date: h.date, label, note: h.note, by: h.byName });
    });
    // A transfer requested by a comité and not yet approved shows live.
    if (letter.pendingTransfer) {
      rows.push({
        key: 'pending', kind: 'pending', date: letter.pendingTransfer.requestedAt,
        label: <>Transfert vers <strong>{nm(letter.pendingTransfer.to)}</strong> demandé par <strong>{letter.pendingTransfer.requestedByName}</strong> — <em>en attente d’approbation du bureau d’ordre</em></>,
        note: letter.pendingTransfer.note, by: '',
      });
    }
    (letter.pieces || []).forEach((p) => { if (p.uploadedAt) rows.push({ key: 'p' + p.id, kind: 'note', date: p.uploadedAt, label: <>Fichier ajouté : <strong>{p.nom}</strong></> }); });
    // The route: every committee the letter passed through, in order.
    const chain = (() => {
      const steps = [];
      for (const h of letter.commissionHisto || []) {
        if (h.type === 'retire') steps.pop();
        else if ((h.type === 'assigne' || h.type === 'transfert') && h.committee) steps.push(h.committee);
      }
      if (letter.commission && steps[steps.length - 1] !== letter.commission) steps.push(letter.commission);
      return steps.filter((s, i) => i === 0 || s !== steps[i - 1]).map(nm);
    })();
    const transfers = (letter.commissionHisto || []).filter((h) => h.type === 'transfert').length;
    return { rows: rows.sort((x, y) => (x.date || '') < (y.date || '') ? -1 : 1), chain, transfers };
  })();

  const committeeName = (cid) => (committees.find((c) => c.id === cid)?.nom) || cid || '—';

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    api.committees().then((d) => { if (!cancelled) setCommittees(d.items || []); }).catch(() => {});
    api.users().then((d) => { if (!cancelled) setUsers(d.items || []); }).catch(() => {});
    // The list endpoint is the only read endpoint; find by id from a full scan.
    api.listLetters({ limit: 500, sort: 'date' })
      .then((d) => {
        if (cancelled) return;
        const found = d.items.find((l) => l.id === id) || null;
        setLetter(found);
        setCommittee(found ? (found.commission || '') : '');
        setLoading(false);
        const canAutoSee = isAdmin || holdsLetter(found);
        if (found?.commission && found.unread && canAutoSee) {
          api.addCommissionEvent(found.id, { type: 'vu_comite' })
            .then((updated) => { if (!cancelled) setLetter(updated.item); })
            .catch(() => {});
        }
      })
      .catch(() => { if (!cancelled) { setError('Erreur'); setLoading(false); } });
    return () => { cancelled = true; };
  }, [id, canHandleCommittee]);

  useEffect(() => {
    if (!editing) return undefined;
    const onKeyDown = (event) => { if (event.key === 'Escape' && !busy) setEditing(false); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editing, busy]);

  const saveEdits = async (data) => {
    setBusy(true);
    setError('');
    try {
      const { files = [], commission, ...changes } = data;
      const commissionChanged = (commission || null) !== (letter.commission || null);
      const bureau = isAdmin || user?.role === 'supervisor' || user?.role === 'daf';
      if (commissionChanged && bureau) {
        changes.commission = commission;
        changes.statut = commission ? 'en_cours' : 'recu';
      }
      // A comité's commission change becomes a transfer *request*: the server
      // answers early with a pendingTransfer and applies no other fields, so
      // field edits must be sent in a separate call before the transfer.
      await api.updateLetter(letter.id, changes);
      if (commissionChanged && !bureau) {
        const d = await api.updateLetter(letter.id, { commission: commission || null });
        if (d.pendingApproval) setNotice(d.message || 'Transfert soumis — en attente d’approbation du bureau d’ordre');
      }
      for (const file of files) {
        await api.uploadPieceDirect(letter.id, file);
      }
      const refreshed = await api.listLetters({ limit: 500, sort: 'date' });
      const updated = refreshed.items.find((item) => item.id === letter.id);
      if (updated) setLetter(updated);
      setCommittee(updated?.commission || commission || '');
      setEditing(false);
    } catch (e) { setError(e.message || 'Erreur'); }
    finally { setBusy(false); }
  };

  const decideTransfer = async (action) => {
    if (!letter?.pendingTransfer) return;
    setBusy(true);
    setError('');
    try {
      const d = await api.transferApproval(letter.id, action);
      setLetter(d.item);
      setNotice(d.message || '');
    } catch (e) { setError(e.message || 'Erreur'); }
    finally { setBusy(false); }
  };

  const assignCommittee = async () => {
    if (!letter) return;
    setBusy(true);
    setError('');
    try {
      // Comité = nom uniquement : attribuer un comité ne change pas le statut
      // ni la responsabilité (responsable = employé assigné).
      const d = await api.updateLetter(letter.id, { commission: committee || null });
      setLetter(d.item);
      setNotice(d.pendingApproval ? (d.message || 'Transfert soumis — en attente d’approbation du bureau d’ordre') : '');
    } catch (e) { setError(e.message || 'Erreur'); }
    setBusy(false);
  };

  const assignEmployee = async (id) => {
    if (!letter) return;
    setBusy(true); setError('');
    try { const d = await api.updateLetter(letter.id, { assignedTo: id || null }); setLetter(d.item); }
    catch (e) { setError(e.message || 'Erreur'); }
    setBusy(false);
  };

  const addEvent = async (type) => {
    if (!letter) return;
    setBusy(true);
    setError('');
    try {
      const d = await api.addCommissionEvent(letter.id, { type, note });
      setLetter(d.item);
      setNote('');
    } catch (e) { setError(e.message || 'Erreur'); }
    setBusy(false);
  };

  const [confirmDelete, setConfirmDelete] = useState(false);

  const remove = async () => {
    if (!letter) return;
    if (!confirmDelete) { setConfirmDelete(true); return; }
    try {
      await api.deleteLetter(letter.id);
      navigate('/archive');
    } catch (e) { setError(e.message || 'Erreur'); }
  };

  const openPiece = async (pieceId, nom = '') => {
    setError('');
    const piece = (letter.pieces || []).find((p) => p.id === pieceId);
    if (piece && /\.(jpe?g|png)$/i.test(piece.nom)) {
      try {
        const d = await api.fileLink('piece', letter.id + '/' + pieceId);
        setPreviewPiece({ id: pieceId, nom: piece.nom, url: d.url, type: piece.nom.split('.').pop() });
      } catch (e) { setError(e.message || 'Erreur'); }
      return;
    }
    try { await api.openPiece(letter.id, pieceId, nom); }
    catch (e) { setError(e.message || 'Erreur'); }
  };

  const doRenamePiece = async () => {
    if (!renamePieceId || !renameValue.trim()) return;
    setBusy(true);
    setError('');
    try {
      await api.renamePiece(letter.id, renamePieceId, renameValue.trim());
      setRenamePieceId(null);
      setRenameValue('');
      setNotice('Pièce renommée.');
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  };

  if (loading) return <div className="page"><div className="card">{t('common.loading')}</div></div>;
  if (error && !letter) return <div className="page"><div className="card">{error}</div></div>;
  if (!letter) return <div className="page"><div className="card">Introuvable</div></div>;

  const info = (key, value) => (
    <div key={key} className="detail-row">
      <div className="detail-label">{t(key)}</div>
      <div className="detail-value">{value}</div>
    </div>
  );

  return (
    <div className="page page-narrow">
      <div className="page-header">
        <div className="page-title-copy"><span className="page-title-kicker">Correspondance</span><h1>{t('detail.title')}</h1></div>
        <div className="page-actions">
          <button className="btn btn-secondary" onClick={() => navigate('/archive')}>{t('detail.back')}</button>
          {canEdit && <button className="btn btn-primary" onClick={() => { setError(''); setEditing(true); }}>Modifier</button>}
          {(isBureau || perms.delete) && <button className="btn btn-danger" onClick={remove}>{confirmDelete ? t('detail.confirmDelete') || 'Confirmer ?' : t('detail.delete')}</button>}
        </div>
      </div>
      {readOnlyComite && <div className="account-notice" role="status">Cette lettre est maintenant dans le comité « {committeeName(letter.commission)} ». Vous pouvez la consulter, mais plus la modifier.</div>}
      {pendingTransfer && (
        <div className="pending-transfer-notice" role="status">
          <div className="pending-transfer-copy">
            <strong>Transfert en attente d’approbation</strong>
            <span>
              Demande de transfert vers « {committeeName(pendingTransfer.to)} »
              {pendingTransfer.requestedByName ? ` — demandé par ${pendingTransfer.requestedByName}` : ''}
              {pendingTransfer.requestedAt ? ` le ${fmtDateTime(pendingTransfer.requestedAt)}` : ''}
              {pendingTransfer.note ? <> — « {pendingTransfer.note} »</> : null}
            </span>
          </div>
          {isBureau ? (
            <div className="pending-transfer-actions">
              <button className="btn btn-primary btn-sm" onClick={() => decideTransfer('approve')} disabled={busy}>Approuver</button>
              <button className="btn btn-secondary btn-sm" onClick={() => decideTransfer('reject')} disabled={busy}>Refuser</button>
            </div>
          ) : (!isReadOnly && (
            <button className="btn btn-secondary btn-sm" onClick={() => decideTransfer('cancel')} disabled={busy}>Annuler la demande</button>
          ))}
        </div>
      )}
      <div className="card">
        {info('detail.numero', letter.numeroLettre || '—')}
        {info('detail.objet', letter.objet)}
        {info('detail.resume', letter.resume)}
        {info('detail.direction', t('direction.' + (letter.direction || 'entrant')))}
        {info('detail.type', t('type.' + (letter.type || 'autre')))}
        {info('detail.categorie', t('categorie.' + (letter.categorie || 'autre')))}
        {info('detail.statut', (
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span className={'badge statut-' + letter.statut}>
              {letter.statut === 'archive' ? '✓ Clôturé (Archivé)' : letter.statut === 'en_cours' ? 'En traitement' : !letter.assignedTo ? 'À affecter' : t('status.' + (letter.statut || 'recu'))}
            </span>
            {!letter.assignedTo && letter.statut !== 'archive' && (
              <span className="badge" style={{ background: '#e0f2fe', color: '#0369a1' }}>Sans responsable</span>
            )}
            {(letter.transferred || (letter.commissionHisto || []).some((h) => h.type === 'transfert')) && (
              <span className="badge badge-transfert">{t('badge.transferred')}</span>
            )}
          </div>
        ))}
        {info('detail.priorite', <PriorityPills value={letter.priorite} />)}
        {info('detail.commission', letter.commission ? committeeName(letter.commission) : '—')}
        {/* Responsable = employé assigné : le plus important. */}
        {info('Responsable', (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <strong>{users.find((u) => u.id === letter.assignedTo)?.name || (letter.assignedTo ? String(letter.assignedTo) : '—')}</strong>
            {!isReadOnly && (
              <Select ariaLabel="Responsable" value={letter.assignedTo || ''} onChange={assignEmployee} disabled={busy}
                options={[{ value: '', label: '— Choisir un responsable —' }, ...users.map((u) => ({ value: u.id, label: (u.name || u.username) + (u.role ? ` · ${u.role}` : '') }))]} />
            )}
          </span>
        ))}
        {info('detail.expediteur', [letter.expediteur?.nom, letter.expediteur?.fonction, letter.expediteur?.service].filter(Boolean).join(' — ') || '—')}
        {info('detail.destinataire', [letter.destinataire?.nom, letter.destinataire?.fonction, letter.destinataire?.service].filter(Boolean).join(' — ') || '—')}
        {info('detail.dateEmission', fmtDate(letter.dateEmission))}
        {info('detail.dateReception', fmtDate(letter.dateReception))}
        {info('detail.pieces',
          (letter.pieces || []).length === 0 ? '—' : (
            <div className="file-list">
              {letter.pieces.map((p) => {
                const isImage = /\.(jpe?g|png)$/i.test(p.nom);
                const isRenaming = renamePieceId === p.id;
                return (
                  <div key={p.id} className="file-row">
                    {isImage && p.hasFile ? (
                      <img src={api.fileLink('piece', letter.id + '/' + p.id)} alt={p.nom} className="piece-thumb" onClick={() => openPiece(p.id, p.nom)} />
                    ) : p.hasFile ? (
                      <button type="button" className="btn-link" onClick={() => openPiece(p.id, p.nom)} onMouseEnter={() => api.warmFile('piece', `${letter.id}/${p.id}`)} onTouchStart={() => api.warmFile('piece', `${letter.id}/${p.id}`)}>{p.nom}</button>
                    ) : (
                      <span>{p.nom}</span>
                    )}
                    {isRenaming ? (
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginLeft: 8 }}>
                        <input className="form-input" value={renameValue} onChange={(e) => setRenameValue(e.target.value)} autoFocus />
                        <button type="button" className="btn btn-primary btn-sm" onClick={doRenamePiece} disabled={busy}>OK</button>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setRenamePieceId(null); setRenameValue(''); }}>Annuler</button>
                      </div>
                    ) : (
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setRenamePieceId(p.id); setRenameValue(p.nom || ''); }} title="Renommer">✎</button>
                    )}
                    <span className="muted">{p.taille ? fmtSize(p.taille) : ''}{p.hasFile ? '' : ' (' + t('detail.demoFile') + ')'}</span>
                  </div>
                );
              })}
            </div>
          )
        )}
      </div>

      {canSeeHistory && <div className="card">
        <h2 className="card-title">Suivi du courrier {timeline.transfers > 0 && <span className="badge badge-transfert" style={{ marginLeft: 8, verticalAlign: 'middle' }}>{timeline.transfers} transfert{timeline.transfers > 1 ? 's' : ''}</span>}</h2>
        {timeline.chain.length > 1 && (
          <div className="histo-chain" title="Comités par lesquels ce courrier est passé">
            <span className="chain-label">Parcours</span>
            {timeline.chain.map((c, i) => (
              <span key={i} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                {i > 0 && <span className="chain-arrow">→</span>}
                <span className={'chain-chip' + (i === timeline.chain.length - 1 ? ' chain-now' : '')}>{c}</span>
              </span>
            ))}
          </div>
        )}
        <div className="histo timeline">
          {timeline.rows.map((h) => (
            <div key={h.key} className="histo-item">
              <span className={'histo-dot dot-' + h.kind} />
              <div>
                <div>{h.label}</div>
                {h.note && <div className="muted">Note : {h.note}</div>}
                <div className="muted small">{fmtDateTime(h.date)}{h.by ? ' — ' + h.by : ''}</div>
              </div>
            </div>
          ))}
        </div>
      </div>}

      {canHandleCommittee && (
        <>
          {(canManage || letter.commission) && <div className="card">
            <h2 className="card-title">{letter.commission ? 'Traitement et suivi du courrier' : 'Affectation à un comité'}</h2>
            {!letter.commission && (
              <p className="muted" style={{ marginBottom: 12 }}>
                Ce courrier est actuellement <strong>À affecter</strong>. Sélectionnez un comité destinataire pour le mettre <strong>En traitement</strong>.
              </p>
            )}
            {canTransfer && <div className="status-actions">
                <Select ariaLabel="Comité" value={committee} onChange={(v) => setCommittee(v)} options={[...(isBureau ? [{ value: '', label: t('commission.none') }] : []), ...committees.map((c) => ({ value: c.id, label: c.nom }))]} />
                <button className="btn btn-primary" onClick={assignCommittee} disabled={busy}>{letter.commission ? 'Transférer à ce comité' : 'Affecter et transmettre'}</button>
              </div>}
            {letter.commission && !isReadOnly && (
              <div className="status-actions" style={{ marginTop: 12 }}>
                {letter.statut !== 'archive' ? (
                  <button className="btn btn-primary" onClick={() => addEvent('traite_comite')} disabled={busy}>
                    ✓ Clôturer le courrier (Marquer comme traité)
                  </button>
                ) : (
                  <span className="badge statut-traite" style={{ fontSize: 13, padding: '6px 12px' }}>✓ Courrier clôturé et archivé</span>
                )}
              </div>
            )}
            {canManage && !isReadOnly && <label className="field" style={{ marginTop: 12 }}>
              <span>Ajouter une note de suivi</span>
              <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note interne sur l'état d'avancement du dossier…" />
            </label>}
          </div>}

        </>
      )}
      {notice && <div className="account-notice" role="status">{notice}</div>}
      {error && <div className="form-error">{error}</div>}
      {editing && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setEditing(false); }}>
        <section className="modal" role="dialog" aria-modal="true" aria-labelledby="letter-edit-title">
          <header className="modal-head"><h2 id="letter-edit-title">Modifier le courrier</h2><button type="button" className="modal-close" onClick={() => setEditing(false)} aria-label="Fermer" disabled={busy}>×</button></header>
          <LetterForm key={letter.id} initialLetter={letter} onSubmit={saveEdits} onCancel={() => setEditing(false)} busy={busy} error={error} />
        </section>
      </div>}
      {previewPiece && (
        <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setPreviewPiece(null); }}>
          <section className="modal" style={{ width: 'min(700px, 90vw)', maxHeight: '90vh', display: 'flex', flexDirection: 'column' }} role="dialog" aria-modal="true">
            <header className="modal-head">
              <h2 id="preview-title">Aperçu — {previewPiece.nom}</h2>
              <button type="button" className="modal-close" onClick={() => setPreviewPiece(null)} aria-label="Fermer">×</button>
            </header>
            <div style={{ padding: 18, overflow: 'auto', display: 'flex', justifyContent: 'center', alignItems: 'center', flex: 1 }}>
              <img src={previewPiece.url} alt={previewPiece.nom} style={{ maxWidth: '100%', maxHeight: '70vh', borderRadius: 8, border: '1px solid var(--border)' }} />
            </div>
            <div className="modal-foot" style={{ padding: '10px 18px' }}>
              <button type="button" className="btn btn-secondary" onClick={() => setPreviewPiece(null)}>Fermer</button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

