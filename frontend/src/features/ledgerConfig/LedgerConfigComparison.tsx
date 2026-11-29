import type { ConfigurationSnapshot, LedgerConfiguration, LedgerField } from "./model";
import type { configurationViews, fieldDisplayName } from "./LedgerViewOrder";
import type { LedgerWorkflowEditor } from "./LedgerWorkflowEditor";

type PreviewParts = {
  viewOptions: typeof configurationViews;
  displayName: typeof fieldDisplayName;
  fieldTypes: Record<LedgerField["type"], string>;
  WorkflowEditor: typeof LedgerWorkflowEditor;
};

function ConfigurationPreview({
  definition,
  parts: { viewOptions, displayName, fieldTypes, WorkflowEditor },
}: {
  definition: LedgerConfiguration;
  parts: PreviewParts;
}) {
  return (
    <div className="config-preview">
      <p>{definition.name || "未命名台账"}</p>
      <table>
        <thead>
          <tr>
            {["字段", "类型", "必填", "列表", "查询"].map(label => <th key={label}>{label}</th>)}
          </tr>
        </thead>
        <tbody>
          {definition.fields.map((field, index) => (
            <tr key={index}>
              <td>
                {field.label || "未命名字段"}
                <small>{field.key}</small>
              </td>
              <td>{fieldTypes[field.type]}</td>
              <td>{field.required ? "是" : "否"}</td>
              <td>
                {definition.listFields.includes(field.key) ? "显示" : "隐藏"}
              </td>
              <td>
                {definition.queryFields.includes(field.key) ? "允许" : "关闭"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {viewOptions.map(({ property, label }) => (
        <div className="config-order" key={property}>
          <p>{label}顺序</p>
          {definition[property].length ? (
            <ol aria-label={`${label}顺序`}>
              {definition[property].map((key, index) => (
                <li key={index}>{displayName(definition, key)}</li>
              ))}
            </ol>
          ) : <p>无</p>}
        </div>
      ))}
      {definition.workflow ? (
        <details>
          <summary>查看流程图</summary>
          <WorkflowEditor workflow={definition.workflow} fields={definition.fields} disabled />
        </details>
      ) : <p>此版本未保存流程。</p>}
    </div>
  );
}

export default function LedgerConfigComparison({
  compared,
  draft,
  parts,
}: {
  compared: ConfigurationSnapshot;
  draft: LedgerConfiguration;
  parts: PreviewParts;
}) {
  return (
    <section aria-label="版本比较">
      <h2>版本 {compared.version} 与当前草稿的差异</h2>
      <p>
        {JSON.stringify(compared.definition) === JSON.stringify(draft)
          ? "配置内容相同。"
          : "配置内容不同，可核对下方两份配置。"}
      </p>
      {parts.viewOptions.map(({ property, label }) =>
        JSON.stringify(compared.definition[property]) !== JSON.stringify(draft[property])
          ? <p key={property}>{label}顺序已变化。</p> : null,
      )}
      <div className="config-comparison">
        <div>
          <h3>历史版本 {compared.version}</h3>
          <ConfigurationPreview definition={compared.definition} parts={parts} />
        </div>
        <div>
          <h3>当前草稿</h3>
          <ConfigurationPreview definition={draft} parts={parts} />
        </div>
      </div>
    </section>
  );
}
