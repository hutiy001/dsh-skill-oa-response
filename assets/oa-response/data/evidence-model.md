# Evidence Model｜证据模型

来源文件与证据单元分离。来源文件记录文件身份、版本、哈希和来源；证据单元记录 exact_quote、context、document_location、extraction_method、verification_status、evidence_type、support_scope、limits、linked_conclusions。

位置字段区分 PDF 页码、印刷页码、段落号、权利要求号、图号、表格和页面区域。哈希不证明真实性。Schema 见 schemas/evidence.schema.json。
