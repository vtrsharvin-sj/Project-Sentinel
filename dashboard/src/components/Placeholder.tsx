export default function Placeholder({ title }: { title: string }) {
  return (
    <section>
      <h2 className="page-title">{title}</h2>
      <div className="card">
        <p className="muted">This view is populated by a later task.</p>
      </div>
    </section>
  )
}

