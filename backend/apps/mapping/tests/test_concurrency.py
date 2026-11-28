import threading

from apps.mapping.llm import LLMOutcome, LLMRateLimit
from apps.mapping.mapper import map_csv


def test_five_concurrent_calls_finish_before_next_five(tmp_path):
    columns = [f'unknown_field_{i}' for i in range(12)]
    path = tmp_path / 'input.csv'
    path.write_text(','.join(columns) + '\n' + ','.join(['sample'] * 12) + '\n')

    class Client:
        model = 'fake'

        def __init__(self):
            self.lock = threading.Lock()
            self.barriers = [threading.Barrier(5), threading.Barrier(5), threading.Barrier(2)]
            self.active = self.peak = self.finished = 0
            self.calls = []

        def suggest(self, pending, catalog, detection):
            assert len(pending) == 1
            index = int(pending[0].source_column.rsplit('_', 1)[1])
            group = index // 5
            with self.lock:
                assert self.finished >= group * 5
                self.active += 1
                self.peak = max(self.peak, self.active)
                self.calls.append(index)
            self.barriers[group].wait(timeout=5)
            with self.lock:
                self.active -= 1
                self.finished += 1
            return LLMOutcome()

    client = Client()
    result = map_csv(path, llm_client=client)
    assert client.peak == 5
    assert sorted(client.calls) == list(range(12))
    assert result.llm_info['columns_sent'] == 12


def test_api_failure_continues_later_groups_after_current_group_finishes(tmp_path):
    columns = [f'unknown_field_{i}' for i in range(10)]
    path = tmp_path / 'input.csv'
    path.write_text(','.join(columns) + '\n' + ','.join(['sample'] * 10) + '\n')

    class Client:
        model = 'fake'

        def __init__(self):
            self.calls = []

        def suggest(self, pending, catalog, detection):
            name = pending[0].source_column
            self.calls.append(name)
            if name.endswith('_0'):
                raise LLMRateLimit('HTTP 429')
            return LLMOutcome()

    client = Client()
    result = map_csv(path, llm_client=client)
    assert len(client.calls) == 10
    assert result.llm_info['columns_sent'] == 10
    assert '429' in result.llm_info['error']
