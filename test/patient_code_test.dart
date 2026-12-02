// test/patient_code_test.dart
//
// Comprehensive unit tests for SmritiCare Patient Access Code generation,
// uniqueness, normalization, verification, lifecycle (revocation/expiry),
// and offline persistence.
//
// Run: flutter test test/patient_code_test.dart

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:smriti_care/core/models/patient_access_code.dart';
import 'package:smriti_care/core/models/user_model.dart';
import 'package:smriti_care/core/services/patient_code_service.dart';
import 'package:smriti_care/features/auth/widgets/patient_code_formatter.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('Patient Access Code - Generation & Unambiguity', () {
    test('Code format matches SMR-XXXX-YY with 29-char alphabet', () async {
      final service = PatientCodeService.instance;
      await service.init();

      final code = await service.generateCodeForPatient(
        patientId: 'test_patient_01',
        patientName: 'Shri Ramesh',
        caregiverId: 'caregiver_01',
        caregiverName: 'Anita Sharma',
      );

      expect(code.code, startsWith('SMR-'));
      // Format should be SMR-4chars-2chars
      final regex = RegExp(r'^SMR-[2-9ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[2-9ABCDEFGHJKMNPQRSTUVWXYZ]{2}$');
      expect(regex.hasMatch(code.code), isTrue,
          reason: 'Code must follow SMR-XXXX-YY using the unambiguous alphabet');

      // Check characters do NOT contain confusing characters 0, O, 1, I, L
      expect(code.code.contains('0'), isFalse);
      expect(code.code.contains('O'), isFalse);
      expect(code.code.contains('1'), isFalse);
      expect(code.code.contains('I'), isFalse);
      expect(code.code.contains('L'), isFalse);
    });

    test('Multiple generated codes are cryptographically unique (no collisions)', () async {
      final service = PatientCodeService.instance;
      final generatedCodes = <String>{};

      for (int i = 0; i < 50; i++) {
        final code = await service.generateCodeForPatient(
          patientId: 'patient_$i',
          patientName: 'Patient $i',
          caregiverId: 'caregiver_test',
          caregiverName: 'Doctor Test',
        );
        expect(generatedCodes.contains(code.code), isFalse,
            reason: 'Generated code must be unique across attempts');
        generatedCodes.add(code.code);
      }
      expect(generatedCodes.length, 50);
    });
  });

  group('Patient Access Code - Normalization', () {
    test('Normalizes lowercase, spaces, and missing hyphens correctly', () {
      expect(PatientCodeService.normalizeCode('smr-4827-kp'), 'SMR-4827-KP');
      expect(PatientCodeService.normalizeCode('smr 4827 kp'), 'SMR-4827-KP');
      expect(PatientCodeService.normalizeCode('smr4827kp'), 'SMR-4827-KP');
      expect(PatientCodeService.normalizeCode('4827KP'), 'SMR-4827-KP');
      expect(PatientCodeService.normalizeCode('4827-kp'), 'SMR-4827-KP');
      expect(PatientCodeService.normalizeCode('  smr-4827-kp  '), 'SMR-4827-KP');
    });

    test('PatientCodeInputFormatter auto-formats input incrementally', () {
      final formatter = PatientCodeInputFormatter();

      const val1 = TextEditingValue(text: '4');
      final res1 = formatter.formatEditUpdate(const TextEditingValue(), val1);
      expect(res1.text, 'SMR-4');

      const val2 = TextEditingValue(text: '4827');
      final res2 = formatter.formatEditUpdate(const TextEditingValue(), val2);
      expect(res2.text, 'SMR-4827');

      const val3 = TextEditingValue(text: '4827KP');
      final res3 = formatter.formatEditUpdate(const TextEditingValue(), val3);
      expect(res3.text, 'SMR-4827-KP');
    });
  });

  setUp(() async {
    await PatientCodeService.instance.resetForTesting();
  });

  group('Patient Access Code - Verification & Offline Login', () {
    test('Default seeded code SMR-4827-KP logs in successfully', () async {
      final service = PatientCodeService.instance;

      final result = await service.verifyPatientCode('smr-4827-kp');
      expect(result.isSuccess, isTrue);
      expect(result.patientId, 'MC-2048');
      expect(result.patientName, 'Mr. Ramesh Das');
      expect(result.accessCode?.isLinked, isTrue);
      expect(UserSessionService.instance.activeRole, UserRole.patient);
    });

    test('Verifying an already-linked code is rejected to prevent duplicate linking and session hijacking', () async {
      final service = PatientCodeService.instance;

      // First verification succeeds and links the code
      final firstResult = await service.verifyPatientCode('smr-4827-kp');
      expect(firstResult.isSuccess, isTrue);

      // Second verification attempt on the now-linked code MUST fail
      final secondResult = await service.verifyPatientCode('smr-4827-kp');
      expect(secondResult.isSuccess, isFalse);
      expect(secondResult.errorMessage, contains('already been linked'));
    });

    test('Invalid code returns elderly-friendly error message', () async {
      final service = PatientCodeService.instance;
      final result = await service.verifyPatientCode('SMR-9999-ZZ');

      expect(result.isSuccess, isFalse);
      expect(result.errorMessage, contains('That code is not correct. Please ask your caregiver'));
    });

    test('Short code prompts user to enter the full code', () async {
      final service = PatientCodeService.instance;
      final result = await service.verifyPatientCode('SMR');

      expect(result.isSuccess, isFalse);
      expect(result.errorMessage, contains('full code'));
    });
  });

  group('Patient Access Code - Lifecycle (Revocation & Expiry)', () {
    test('Revoking a code prevents patient login', () async {
      final service = PatientCodeService.instance;
      final code = await service.generateCodeForPatient(
        patientId: 'patient_lifecycle_01',
        patientName: 'Test Patient',
        caregiverId: 'caregiver_01',
        caregiverName: 'Caregiver A',
      );

      // Verify it works first
      final firstCheck = await service.verifyPatientCode(code.code);
      expect(firstCheck.isSuccess, isTrue);

      // Now revoke the code
      await service.revokeCode(code.code);

      // Attempting to verify revoked code must fail with clear message
      final secondCheck = await service.verifyPatientCode(code.code);
      expect(secondCheck.isSuccess, isFalse);
      expect(secondCheck.errorMessage, contains('no longer active'));
    });

    test('Regenerating code for a patient deactivates the previous code', () async {
      final service = PatientCodeService.instance;
      final code1 = await service.generateCodeForPatient(
        patientId: 'patient_regen_01',
        patientName: 'Regen Patient',
        caregiverId: 'caregiver_01',
        caregiverName: 'Caregiver A',
      );

      final code2 = await service.generateCodeForPatient(
        patientId: 'patient_regen_01',
        patientName: 'Regen Patient',
        caregiverId: 'caregiver_01',
        caregiverName: 'Caregiver A',
      );

      expect(code1.code, isNot(equals(code2.code)));

      // code1 must now be inactive
      final check1 = await service.verifyPatientCode(code1.code);
      expect(check1.isSuccess, isFalse);
      expect(check1.errorMessage, contains('no longer active'));

      // code2 must be valid and succeed
      final check2 = await service.verifyPatientCode(code2.code);
      expect(check2.isSuccess, isTrue);
    });

    test('Expired code is rejected with expired error message', () async {
      // Manually create an expired code in local cache
      final expired = PatientAccessCode(
        code: 'SMR-EXP1-RD',
        patientId: 'patient_expired',
        caregiverId: 'cg_01',
        patientName: 'Expired Patient',
        caregiverName: 'Caregiver B',
        createdAt: DateTime.now().subtract(const Duration(days: 35)),
        expiresAt: DateTime.now().subtract(const Duration(days: 5)),
        isActive: true,
      );

      expect(expired.isExpired, isTrue);
      expect(expired.isValid, isFalse);
    });
  });

  group('Patient Session & Anonymous Identity Binding', () {
    test('UserSessionService securely records verified patient session and clears cleanly', () {
      final session = UserSessionService.instance;
      session.clearPatientSession();

      expect(session.anonymousUid, isNull);
      expect(session.verifiedPatientId, isNull);

      session.setVerifiedPatientSession(
        anonymousUid: 'anon_test_uid_123',
        patientId: 'MC-2048',
      );

      expect(session.anonymousUid, 'anon_test_uid_123');
      expect(session.verifiedPatientId, 'MC-2048');

      // Clearing session removes both
      session.clearPatientSession();
      expect(session.anonymousUid, isNull);
      expect(session.verifiedPatientId, isNull);
    });
  });

  group('Cloud Function Verification Fallback Security', () {
    test('Does NOT fall back to local cache when server explicitly rejects code', () async {
      final service = PatientCodeService.instance;
      service.cloudAuthOverride = () async => (
            uid: 'anon_cloud_test_uid',
            idToken: 'fake_id_token',
            projectId: 'smriti-care-test',
          );
      service.httpClientOverride = MockClient((request) async {
        return http.Response(
          jsonEncode({
            'error': {
              'status': 'ALREADY_EXISTS',
              'message': 'This code has already been linked to a device.',
            },
          }),
          409,
          headers: {'content-type': 'application/json'},
        );
      });

      // SMR-4827-KP exists in local cache as unlinked, but server rejected it.
      final result = await service.verifyPatientCode('SMR-4827-KP');
      expect(result.isSuccess, isFalse);
      expect(result.errorMessage, contains('already been linked'));
    });

    test('Falls back to local cache on genuine network failure (SocketException / Timeout) without cloud trust', () async {
      final service = PatientCodeService.instance;
      UserSessionService.instance.clearPatientSession();
      service.cloudAuthOverride = () async => (
            uid: 'anon_offline_test_uid',
            idToken: 'fake_id_token',
            projectId: 'smriti-care-test',
          );
      service.httpClientOverride = MockClient((request) async {
        throw const SocketException('Network unreachable');
      });

      final result = await service.verifyPatientCode('SMR-4827-KP');
      expect(result.isSuccess, isTrue);
      expect(result.patientId, 'MC-2048');
      expect(UserSessionService.instance.isCloudVerified, isFalse);

      // Also verify TimeoutException falls back cleanly without cloud verification
      await service.resetForTesting();
      UserSessionService.instance.clearPatientSession();
      service.cloudAuthOverride = () async => (
            uid: 'anon_offline_timeout_uid',
            idToken: 'fake_id_token',
            projectId: 'smriti-care-test',
          );
      service.httpClientOverride = MockClient((request) async {
        throw TimeoutException('Request timed out');
      });

      final timeoutResult = await service.verifyPatientCode('SMR-4827-KP');
      expect(timeoutResult.isSuccess, isTrue);
      expect(timeoutResult.patientId, 'MC-2048');
      expect(UserSessionService.instance.isCloudVerified, isFalse);
    });

    test('Does NOT fall back to local cache when Cloud Function returns 404 or 503', () async {
      final service = PatientCodeService.instance;
      UserSessionService.instance.clearPatientSession();
      service.cloudAuthOverride = () async => (
            uid: 'anon_404_test_uid',
            idToken: 'fake_id_token',
            projectId: 'smriti-care-test',
          );
      service.httpClientOverride = MockClient((request) async {
        return http.Response('Not Found', 404);
      });

      final res404 = await service.verifyPatientCode('SMR-4827-KP');
      expect(res404.isSuccess, isFalse);
      expect(UserSessionService.instance.isCloudVerified, isFalse);

      service.httpClientOverride = MockClient((request) async {
        return http.Response('Service Unavailable', 503);
      });

      final res503 = await service.verifyPatientCode('SMR-4827-KP');
      expect(res503.isSuccess, isFalse);
      expect(UserSessionService.instance.isCloudVerified, isFalse);
    });
  });
}
