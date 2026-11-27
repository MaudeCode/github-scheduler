import SwiftUI

struct FilterSheetState: Decodable, Equatable {
    struct Option: Decodable, Equatable {
        let value: String
        let label: String
        let group: String?
    }

    struct Field: Decodable, Equatable {
        let key: String
        let label: String
        var value: String
        let placeholder: String?
        let options: [Option]?
    }

    let id: String
    let title: String
    var revision: Int
    var fields: [Field]
}

@MainActor
@Observable
final class FilterEditor {
    private(set) var state: FilterSheetState
    private let edit: (String, String, Int) -> Void
    let close: () -> Void

    init(state: FilterSheetState, edit: @escaping (String, String, Int) -> Void, close: @escaping () -> Void) {
        self.state = state
        self.edit = edit
        self.close = close
    }

    func receive(_ snapshot: FilterSheetState) {
        // A web refresh can cross a keystroke in flight. Keep the typed text until the page acknowledges it.
        if snapshot.revision >= state.revision && snapshot != state { state = snapshot }
    }

    func value(for key: String) -> Binding<String> {
        Binding(get: { self.state.fields.first { $0.key == key }?.value ?? "" }, set: { value in
            guard let index = self.state.fields.firstIndex(where: { $0.key == key }),
                  self.state.fields[index].value != value else { return }
            self.state.fields[index].value = value
            self.state.revision += 1
            self.edit(key, value, self.state.revision)
        })
    }
}

struct FilterSheet: View {
    let editor: FilterEditor

    var body: some View {
        NavigationStack {
            Form {
                ForEach(editor.state.fields, id: \.key) { field in
                    if let options = field.options {
                        Picker(field.label, selection: editor.value(for: field.key)) {
                            ForEach(options.chunkedByGroup, id: \.first?.value) { group in
                                Section {
                                    ForEach(group, id: \.value) { option in
                                        Text(option.label).tag(option.value)
                                    }
                                } header: {
                                    if let label = group.first?.group { Text(label) }
                                }
                            }
                        }
                        .pickerStyle(.navigationLink)
                    } else {
                        TextField(field.label, text: editor.value(for: field.key), prompt: Text(field.placeholder ?? field.label))
                            .accessibilityLabel(field.label)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .submitLabel(.done)
                    }
                }
            }
            .navigationTitle(editor.state.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", systemImage: "checkmark", action: editor.close).labelStyle(.iconOnly)
                }
            }
        }
    }
}

private extension Array where Element == FilterSheetState.Option {
    var chunkedByGroup: [[Element]] {
        reduce(into: []) { groups, option in
            if !groups.isEmpty && groups[groups.count - 1].last?.group == option.group {
                groups[groups.count - 1].append(option)
            } else {
                groups.append([option])
            }
        }
    }
}
