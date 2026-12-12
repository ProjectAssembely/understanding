from understanding import explain as ex


def test_every_task_has_every_level():
    for task in ex.TASKS:
        assert set(ex.TASK_GUIDE[task]) == set(ex.AUDIENCES)


def test_levels_differ_and_name_their_reader():
    simple = ex.for_reader("P", "simple", "explain")
    expert = ex.for_reader("P", "expert", "explain")
    assert "10th-grade" in simple
    assert "experienced developer" in expert
    assert simple.startswith("P\n\n") and expert.startswith("P\n\n")
    assert ex.TASK_GUIDE["explain"]["simple"] in simple
    assert ex.TASK_GUIDE["explain"]["expert"] in expert


def test_task_guides_differ_and_unknowns_fall_back():
    assert ex.for_reader("P", "familiar", "word") != ex.for_reader("P", "familiar", "tour")
    assert ex.for_reader("P", "nonsense", "nope") == ex.for_reader("P", "familiar", "explain")


def test_node_levels_map_to_tasks():
    assert ex._task("function") == ex._task("class") == "explain"
    assert ex._task("module") == "module"
    assert ex._task("system") == "system"
